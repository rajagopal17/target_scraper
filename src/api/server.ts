import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { z, ZodError } from 'zod';
import type { App } from '../app.js';
import { VERSION } from '../app.js';
import { SiteInputSchema } from '../config/schema.js';
import { ConflictError, NotFoundError, RunInProgressError, ScraperError, ValidationError } from '../core/errors.js';
import { normalizeFields } from '../extract/normalize.js';
import { dedupHash } from '../extract/dedup.js';
import { validateMandatory } from '../extract/pipeline.js';

const PREFIX = '/api/v1';

function keysEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb) && a.length > 0 && b.length > 0;
}

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message } });

const parse = <T>(schema: z.ZodType<T>, data: unknown): T => schema.parse(data ?? {});

const ProjectQuery = z.object({
  site: z.string().optional(),
  status: z.enum(['active', 'expired', 'all']).optional(),
  deadline_from: z.string().optional(),
  deadline_to: z.string().optional(),
  sector: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
  format: z.literal('csv').optional(),
});

const SitePatch = z.object({
  name: z.string().min(1).optional(),
  entryUrl: z.string().url().optional(),
  hint: z.string().optional(),
  auth: z.enum(['none', 'form', 'optional']).optional(),
  credentialRef: z.string().regex(/^[A-Z0-9_]+$/).optional(),
  attachments: z.boolean().optional(),
  enabled: z.boolean().optional(),
  budgetOverrides: z.record(z.unknown()).optional(),
}).strict();

const Approve = z.object({ approvedBy: z.string().min(1), notes: z.string().optional() });
const Reject = z.object({ by: z.string().min(1), notes: z.string().min(1) });
const RunBody = z.object({ siteIds: z.array(z.string()).optional(), dryRun: z.boolean().optional(), force: z.boolean().optional() });
const ResolveReview = z.object({
  by: z.string().min(1),
  action: z.enum(['dismiss', 'accept']),
  fields: z.record(z.unknown()).optional(),
});
const By = z.object({ by: z.string().min(1) });

export async function buildServer(app: App): Promise<FastifyInstance> {
  const f = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const { repo, store, orchestrator, audit } = app;

  await f.register(swagger, {
    openapi: {
      info: { title: 'target_scraper', version: VERSION, description: 'Procurement opportunity scraper microservice' },
      components: { securitySchemes: { apiKey: { type: 'apiKey', name: 'x-api-key', in: 'header' } } },
      security: [{ apiKey: [] }],
    },
  });
  await f.register(swaggerUi, { routePrefix: `${PREFIX}/docs` });

  f.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    if (url === `${PREFIX}/health` || url.startsWith(`${PREFIX}/docs`)) return;
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !app.apiKey || !keysEqual(key, app.apiKey)) {
      return err(reply, 401, 'UNAUTHORIZED', 'missing or invalid x-api-key');
    }
  });

  f.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actor = (typeof body.approvedBy === 'string' && body.approvedBy) || (typeof body.by === 'string' && body.by) || 'api';
    audit.record({ event: 'api_call', actor, details: { method: req.method, path: req.routeOptions?.url ?? req.url.split('?')[0], status: reply.statusCode } });
  });

  f.setErrorHandler((e, _req, reply) => {
    if (e instanceof ZodError) return err(reply, 400, 'VALIDATION', e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    if (e instanceof ValidationError) return err(reply, 400, 'VALIDATION', e.message);
    if (e instanceof NotFoundError) return err(reply, 404, 'NOT_FOUND', e.message);
    if (e instanceof RunInProgressError) return err(reply, 409, 'RUN_IN_PROGRESS', `${e.message}${e.runId ? ` (${e.runId})` : ''}`);
    if (e instanceof ConflictError) return err(reply, 409, 'CONFLICT', e.message);
    if ((e as { validation?: unknown }).validation || (e as { statusCode?: number }).statusCode === 400) {
      return err(reply, 400, 'VALIDATION', (e as Error).message);
    }
    if (e instanceof ScraperError) return err(reply, 500, e.code, e.message);
    app.logger.error({ err: (e as Error).message }, 'api error');
    return err(reply, 500, 'INTERNAL', 'internal error');
  });

  const siteView = (id: string) => {
    const s = repo.getSite(id);
    if (!s) throw new NotFoundError(`site ${id}`);
    const versions = repo.listSkillVersions(id);
    return {
      ...s,
      latestApprovedVersion: versions.find((v) => v.status === 'approved')?.version ?? null,
      latestDraftVersion: versions.find((v) => v.status === 'draft')?.version ?? null,
    };
  };

  f.get(`${PREFIX}/health`, async () => {
    let db = 'ok';
    try { repo.db.prepare('SELECT 1').get(); } catch { db = 'error'; }
    const browser = (await app.fetcherHealthy().catch(() => false)) ? 'ok' : 'unavailable';
    return { status: db === 'ok' ? 'ok' : 'degraded', db, browser, version: VERSION };
  });

  // ---- sites ----
  f.get(`${PREFIX}/sites`, async () => repo.listSites().map((s) => siteView(s.id)));
  f.post(`${PREFIX}/sites`, async (req, reply) => {
    const input = SiteInputSchema.parse(req.body ?? {});
    repo.createSite(input);
    return reply.code(201).send(siteView(input.id));
  });
  f.put<{ Params: { id: string } }>(`${PREFIX}/sites/:id`, async (req) => {
    const patch = parse(SitePatch, req.body);
    const cur = repo.getSite(req.params.id);
    if (!cur) throw new NotFoundError(`site ${req.params.id}`);
    const merged = SiteInputSchema.parse({ ...cur, ...patch, id: cur.id });
    repo.updateSite(cur.id, merged);
    return siteView(cur.id);
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/sites/:id/discover`, async (req, reply) => {
    if (!repo.getSite(req.params.id)) throw new NotFoundError(`site ${req.params.id}`);
    const { runId } = orchestrator.startRun({ trigger: 'api', siteIds: [req.params.id], mode: 'discover', dryRun: true });
    return reply.code(202).send({ runId });
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/sites/:id/reset-status`, async (req) => {
    const s = repo.getSite(req.params.id);
    if (!s) throw new NotFoundError(`site ${req.params.id}`);
    const hasApproved = !!repo.latestSkillByStatus(s.id, 'approved');
    const hasDraft = !!repo.latestSkillByStatus(s.id, 'draft');
    repo.setSiteStatus(s.id, hasApproved ? 'ready' : hasDraft ? 'needs_approval' : 'new');
    repo.autoResolveAttention(s.id, ['auth_failed', 'needs_manual_login', 'blocked']);
    return siteView(s.id);
  });

  // ---- skills ----
  f.get<{ Params: { siteId: string } }>(`${PREFIX}/skills/:siteId`, async (req) => {
    if (!repo.getSite(req.params.siteId)) throw new NotFoundError(`site ${req.params.siteId}`);
    return repo.listSkillVersions(req.params.siteId).map(({ dry_run_report: _r, ...v }) => v);
  });
  const versionParam = (v: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ValidationError('version must be a positive integer');
    return n;
  };
  f.get<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version`, async (req) => {
    const v = versionParam(req.params.version);
    const row = repo.getSkillVersion(req.params.siteId, v);
    if (!row) throw new NotFoundError(`skill ${req.params.siteId} v${v}`);
    return { ...row, dry_run_report: row.dry_run_report ? JSON.parse(row.dry_run_report) : null, yaml: store.yaml(req.params.siteId, v) };
  });
  f.get<{ Params: { siteId: string; version: string }; Querystring: { against?: string } }>(`${PREFIX}/skills/:siteId/:version/diff`, async (req, reply) => {
    const v = versionParam(req.params.version);
    let against = req.query.against ? versionParam(req.query.against) : null;
    if (against === null) {
      const prev = repo.listSkillVersions(req.params.siteId).find((r) => r.version < v);
      if (!prev) throw new ValidationError('no earlier version to diff against; pass ?against=');
      against = prev.version;
    }
    return reply.type('text/plain; charset=utf-8').send(store.diff(req.params.siteId, against, v));
  });
  f.post<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version/approve`, async (req) => {
    const body = parse(Approve, req.body);
    store.approve(req.params.siteId, versionParam(req.params.version), body.approvedBy, body.notes);
    return { ok: true };
  });
  f.post<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version/reject`, async (req) => {
    const body = parse(Reject, req.body);
    store.reject(req.params.siteId, versionParam(req.params.version), body.by, body.notes);
    return { ok: true };
  });

  // ---- runs ----
  f.post(`${PREFIX}/runs`, async (req, reply) => {
    const body = parse(RunBody, req.body);
    for (const id of body.siteIds ?? []) if (!repo.getSite(id)) throw new NotFoundError(`site ${id}`);
    const { runId } = orchestrator.startRun({ trigger: 'api', siteIds: body.siteIds, dryRun: body.dryRun, force: body.force });
    return reply.code(202).send({ runId });
  });
  f.get<{ Querystring: { limit?: string } }>(`${PREFIX}/runs`, async (req) => repo.listRuns(req.query.limit ? Number(req.query.limit) : 20));
  f.get<{ Params: { id: string } }>(`${PREFIX}/runs/:id`, async (req) => {
    const r = repo.getRun(req.params.id);
    if (!r) throw new NotFoundError(`run ${req.params.id}`);
    return r;
  });

  // ---- projects ----
  f.get(`${PREFIX}/projects`, async (req) => repo.queryProjects(parse(ProjectQuery, req.query)));
  f.get(`${PREFIX}/projects/export`, async (req, reply) => {
    const q = parse(ProjectQuery, req.query);
    reply.header('content-disposition', 'attachment; filename="projects.csv"');
    return reply.type('text/csv; charset=utf-8').send(repo.exportCsv(q));
  });

  // ---- review ----
  f.get<{ Querystring: { site?: string; resolved?: string } }>(`${PREFIX}/review`, async (req) =>
    repo.listReview({ site: req.query.site, resolved: req.query.resolved === 'true' })
      .map((r) => ({ ...r, resolved: !!r.resolved, payload: r.payload ? JSON.parse(r.payload) : null })));
  f.post<{ Params: { id: string } }>(`${PREFIX}/review/:id/resolve`, async (req) => {
    const body = parse(ResolveReview, req.body);
    const r = repo.getReview(Number(req.params.id));
    if (!r) throw new NotFoundError(`review ${req.params.id}`);
    if (r.resolved) throw new ValidationError('review item already resolved');
    if (body.action === 'accept') {
      const payload = r.payload ? JSON.parse(r.payload) : {};
      const norm = normalizeFields({ related_url: r.url, ...(payload.fields ?? {}), ...(body.fields ?? {}) });
      const invalid = validateMandatory(norm);
      if (invalid) throw new ValidationError(invalid);
      const hash = dedupHash(r.site_id!, norm.project_name!, norm.related_url!);
      const outcome = repo.upsertProject({ ...norm, project_name: norm.project_name!, related_url: norm.related_url!, dedup_hash: hash },
        { runId: r.run_id ?? 'review', siteId: r.site_id! });
      repo.resolveReview(r.id);
      return { ok: true, outcome, dedup_hash: hash };
    }
    repo.resolveReview(r.id);
    return { ok: true };
  });

  // ---- attention ----
  f.get<{ Querystring: { resolved?: string } }>(`${PREFIX}/attention`, async (req) => repo.listAttention(req.query.resolved === 'true'));
  f.post<{ Params: { id: string } }>(`${PREFIX}/attention/:id/resolve`, async (req) => {
    parse(By, req.body);
    const a = repo.getAttention(Number(req.params.id));
    if (!a) throw new NotFoundError(`attention item ${req.params.id}`);
    repo.resolveAttention(a.id);
    return { ok: true };
  });

  // ---- usage ----
  f.get<{ Querystring: { from?: string; to?: string; site?: string } }>(`${PREFIX}/usage`, async (req) => {
    const rows = repo.usage(req.query) as { input_tokens: number; output_tokens: number; cost_usd: number; calls: number }[];
    const totals = rows.reduce((t, r) => ({
      calls: t.calls + r.calls, input_tokens: t.input_tokens + (r.input_tokens ?? 0), output_tokens: t.output_tokens + (r.output_tokens ?? 0),
      cost_usd: Math.round((t.cost_usd + (r.cost_usd ?? 0)) * 1e6) / 1e6,
    }), { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 });
    return { rows, totals };
  });

  return f;
}

export type { FastifyRequest };
