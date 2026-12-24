import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { z, ZodError } from 'zod';
import type { App } from '../app.js';
import { VERSION } from '../app.js';
import { SiteIdSchema, SiteInputSchema } from '../config/schema.js';
import { ConflictError, LlmGuardError, LlmTransportError, NotFoundError, RunInProgressError, SchemaInvalidError, ScraperError, ValidationError } from '../core/errors.js';
import { BudgetError, ProjectSelector } from '../select/project-select.js';
import { normalizeFields } from '../extract/normalize.js';
import { dedupHash } from '../extract/dedup.js';
import { validateMandatory } from '../extract/pipeline.js';
import { registerTopicRoutes } from '../topics/api.js';
import { RateLimiter, allows, assertPublicUrl, authenticate, dnsResolver, parseApiKeys, type Principal, type Resolver, type Scope } from './guard.js';

const PREFIX = '/api/v1';

export interface ServerOptions {
  /** DNS lookup used by the SSRF check on site URLs (tests inject a fake). */
  resolveHost?: Resolver;
  /** Clock for rate-limit windows (tests). */
  now?: () => number;
}

/** Routes that start browser work and spend LLM tokens. Everything else that writes is admin. */
const RUN_ROUTES = new Set([`POST ${PREFIX}/runs`, `POST ${PREFIX}/runs/:id/restart`, `POST ${PREFIX}/sites/:id/discover`]);
/** Ends a run: run scope, but never held back by the hourly limit on starting runs. */
const STOP_ROUTE = `POST ${PREFIX}/runs/:id/stop`;
/** Spends LLM tokens without browser work: run scope, its own hourly limit and USD cap. */
const SELECT_ROUTE = `POST ${PREFIX}/projects/select`;
const ESTIMATE_ROUTE = `POST ${PREFIX}/projects/select/estimate`;
function requiredScope(method: string, route: string | undefined): Scope {
  if (method === 'GET' || method === 'HEAD') return 'read';
  if (`${method} ${route}` === ESTIMATE_ROUTE) return 'read'; // no LLM call
  if (`${method} ${route}` === STOP_ROUTE) return 'run';
  return RUN_ROUTES.has(`${method} ${route}`) || `${method} ${route}` === SELECT_ROUTE ? 'run' : 'admin';
}
const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message } });

const parse = <T>(schema: z.ZodType<T>, data: unknown): T => schema.parse(data ?? {});
const tooMany = (reply: FastifyReply, retryAfterSec: number, message: string) =>
  reply.code(429).header('retry-after', String(retryAfterSec)).send({ error: { code: 'RATE_LIMITED', message } });

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const ProjectQuery = z.object({
  site: SiteIdSchema.optional(),
  status: z.enum(['active', 'expired', 'all']).optional(),
  deadline_from: isoDate.optional(),
  deadline_to: isoDate.optional(),
  sector: z.string().max(200).optional(),
  q: z.string().max(200).optional(),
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

const person = z.string().min(1).max(100);
const Approve = z.object({ approvedBy: person, notes: z.string().max(2000).optional() });
const Reject = z.object({ by: person, notes: z.string().min(1).max(2000) });
const RunBody = z.object({ siteIds: z.array(SiteIdSchema).max(50).optional(), dryRun: z.boolean().optional(), force: z.boolean().optional() }).strict();
const ResolveReview = z.object({
  by: person,
  action: z.enum(['dismiss', 'accept']),
  fields: z.record(z.unknown()).optional(),
});
const By = z.object({ by: person });
const IdParam = z.object({ id: z.coerce.number().int().positive() });
const RunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() });
const SelectFilter = ProjectQuery.omit({ limit: true, offset: true, format: true }).strict();
const SelectBody = z.object({
  /** What the caller is looking for, in plain language. */
  prompt: z.string().trim().min(1).max(2000),
  /** Which projects to consider (same filters as GET /projects; default status=active). */
  filter: SelectFilter.optional(),
  /** Optional: only these project ids (still within the filter). */
  ids: z.array(z.number().int().positive()).max(5000).optional(),
}).strict();
const UsageQuery = z.object({ from: isoDate.optional(), to: isoDate.optional(), site: SiteIdSchema.optional() });

export async function buildServer(app: App, opts: ServerOptions = {}): Promise<FastifyInstance> {
  const f = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    // Accept a caller's correlation id when it is safe to echo; otherwise make one.
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && REQUEST_ID.test(h) ? h : randomUUID(); },
  });
  const { repo, store, orchestrator, audit } = app;
  const principals = parseApiKeys(app.apiKey, app.extraApiKeys);
  const limits = app.config.api.rateLimit;
  const limiter = new RateLimiter(opts.now);
  const resolveHost = opts.resolveHost ?? dnsResolver;
  const who = new WeakMap<FastifyRequest, Principal>();
  const selector = new ProjectSelector({ llm: app.llm, repo, config: () => app.config });

  await f.register(swagger, {
    openapi: {
      info: { title: 'target_scraper', version: VERSION, description: 'Procurement opportunity scraper microservice' },
      components: { securitySchemes: { apiKey: { type: 'apiKey', name: 'x-api-key', in: 'header', description: 'Scopes: read (GET), run (POST /runs, /runs/:id/stop, /runs/:id/restart, /sites/:id/discover), admin (all other writes)' } } },
      security: [{ apiKey: [] }],
    },
  });
  await f.register(swaggerUi, { routePrefix: `${PREFIX}/docs` });

  f.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    const url = req.url.split('?')[0];
    if (url === `${PREFIX}/health` || url.startsWith(`${PREFIX}/docs`)) return;

    const principal = authenticate(principals, req.headers['x-api-key']);
    if (!principal) {
      // Throttle guessing per client address before answering.
      const wait = limiter.hit(`auth:${req.ip}`, limits.authFailuresPerMinute, 60_000);
      await audit.record({ event: 'api_auth_failed', details: { ip: req.ip, path: url, requestId: req.id } });
      if (wait) return tooMany(reply, wait, 'too many failed sign-ins from this address');
      return err(reply, 401, 'UNAUTHORIZED', 'missing or invalid x-api-key');
    }
    who.set(req, principal);

    const need = requiredScope(req.method, req.routeOptions?.url);
    if (!allows(principal.scope, need)) {
      return err(reply, 403, 'FORBIDDEN', `key "${principal.name}" has scope ${principal.scope}; this call needs ${need}`);
    }
    let wait = limiter.hit(`req:${principal.name}`, limits.requestsPerMinute, 60_000);
    if (!wait && RUN_ROUTES.has(`${req.method} ${req.routeOptions?.url}`)) wait = limiter.hit(`run:${principal.name}`, limits.runsPerHour, 3_600_000);
    if (!wait && `${req.method} ${req.routeOptions?.url}` === SELECT_ROUTE) wait = limiter.hit(`select:${principal.name}`, limits.selectsPerHour, 3_600_000);
    if (wait) {
      await audit.record({ event: 'api_rate_limited', actor: principal.name, details: { path: req.routeOptions?.url ?? url, requestId: req.id } });
      return tooMany(reply, wait, `rate limit reached for key "${principal.name}"`);
    }
  });

  f.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const principal = who.get(req);
    if (!principal) return; // unauthenticated calls are audited as api_auth_failed
    const body = (req.body ?? {}) as Record<string, unknown>;
    // The key decides the actor; a name in the body is only what the caller claims, kept for context.
    const claimed = (typeof body.approvedBy === 'string' && body.approvedBy) || (typeof body.by === 'string' && body.by) || undefined;
    await audit.record({
      event: 'api_call', actor: principal.name,
      details: { method: req.method, path: req.routeOptions?.url ?? req.url.split('?')[0], status: reply.statusCode, requestId: req.id, ...(claimed ? { onBehalfOf: claimed } : {}) },
    });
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
    const sc = (e as { statusCode?: number }).statusCode;
    if (sc === 413) return err(reply, 413, 'PAYLOAD_TOO_LARGE', 'request body is larger than 256 KB');
    if (sc === 415) return err(reply, 415, 'UNSUPPORTED_MEDIA_TYPE', 'send application/json');
    if (e instanceof BudgetError) return err(reply, 429, e.code, e.message);
    if (e instanceof ScraperError && e.code === 'SELECT_DISABLED') return err(reply, 503, e.code, e.message);
    if (e instanceof LlmTransportError || e instanceof SchemaInvalidError || e instanceof LlmGuardError) {
      app.logger.error({ err: e.message, code: e.code }, 'llm error in api call');
      return err(reply, 502, 'LLM_ERROR', 'the language model call failed; see the server logs');
    }
    if ((e as Error).name === 'TimeoutError') return err(reply, 504, 'TIMEOUT', 'the request took too long and was stopped');
    if ((e as Error).name === 'AbortError') return err(reply, 499, 'CANCELLED', 'the request was cancelled');
    if (e instanceof ScraperError) return err(reply, 500, e.code, e.message);
    app.logger.error({ err: (e as Error).message }, 'api error');
    return err(reply, 500, 'INTERNAL', 'internal error');
  });

  const siteView = async (id: string) => {
    const s = await repo.getSite(id);
    if (!s) throw new NotFoundError(`site ${id}`);
    const versions = await repo.listSkillVersions(id);
    return {
      ...s,
      latestApprovedVersion: versions.find((v) => v.status === 'approved')?.version ?? null,
      latestDraftVersion: versions.find((v) => v.status === 'draft')?.version ?? null,
    };
  };

  f.get(`${PREFIX}/health`, async () => {
    let db = 'ok';
    try { await repo.ping(); } catch { db = 'error'; }
    const browser = (await app.fetcherHealthy().catch(() => false)) ? 'ok' : 'unavailable';
    return { status: db === 'ok' ? 'ok' : 'degraded', db, browser, version: VERSION };
  });

  // ---- sites ----
  f.get(`${PREFIX}/sites`, async () => Promise.all((await repo.listSites()).map((s) => siteView(s.id))));
  f.post(`${PREFIX}/sites`, async (req, reply) => {
    const input = SiteInputSchema.parse(req.body ?? {});
    await assertPublicUrl(input.entryUrl, resolveHost);
    await repo.createSite(input);
    return reply.code(201).send(await siteView(input.id));
  });
  f.put<{ Params: { id: string } }>(`${PREFIX}/sites/:id`, async (req) => {
    const patch = parse(SitePatch, req.body);
    const cur = await repo.getSite(req.params.id);
    if (!cur) throw new NotFoundError(`site ${req.params.id}`);
    const merged = SiteInputSchema.parse({ ...cur, ...patch, id: cur.id });
    if (patch.entryUrl) await assertPublicUrl(merged.entryUrl, resolveHost);
    await repo.updateSite(cur.id, merged);
    return siteView(cur.id);
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/sites/:id/discover`, async (req, reply) => {
    if (!(await repo.getSite(req.params.id))) throw new NotFoundError(`site ${req.params.id}`);
    const { runId } = await orchestrator.startRun({ trigger: 'api', siteIds: [req.params.id], mode: 'discover', dryRun: true });
    return reply.code(202).send({ runId });
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/sites/:id/reset-status`, async (req) => {
    const s = await repo.getSite(req.params.id);
    if (!s) throw new NotFoundError(`site ${req.params.id}`);
    const hasApproved = !!(await repo.latestSkillByStatus(s.id, 'approved'));
    const hasDraft = !!(await repo.latestSkillByStatus(s.id, 'draft'));
    await repo.setSiteStatus(s.id, hasApproved ? 'ready' : hasDraft ? 'needs_approval' : 'new');
    await repo.autoResolveAttention(s.id, ['auth_failed', 'needs_manual_login', 'blocked']);
    return siteView(s.id);
  });

  // ---- skills ----
  f.get<{ Params: { siteId: string } }>(`${PREFIX}/skills/:siteId`, async (req) => {
    if (!(await repo.getSite(req.params.siteId))) throw new NotFoundError(`site ${req.params.siteId}`);
    return (await repo.listSkillVersions(req.params.siteId)).map(({ dry_run_report: _r, ...v }) => v);
  });
  const versionParam = (v: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ValidationError('version must be a positive integer');
    return n;
  };
  f.get<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version`, async (req) => {
    const v = versionParam(req.params.version);
    const row = await repo.getSkillVersion(req.params.siteId, v);
    if (!row) throw new NotFoundError(`skill ${req.params.siteId} v${v}`);
    return { ...row, dry_run_report: row.dry_run_report ? JSON.parse(row.dry_run_report) : null, yaml: await store.yaml(req.params.siteId, v) };
  });
  f.get<{ Params: { siteId: string; version: string }; Querystring: { against?: string } }>(`${PREFIX}/skills/:siteId/:version/diff`, async (req, reply) => {
    const v = versionParam(req.params.version);
    let against = req.query.against ? versionParam(req.query.against) : null;
    if (against === null) {
      const prev = (await repo.listSkillVersions(req.params.siteId)).find((r) => r.version < v);
      if (!prev) throw new ValidationError('no earlier version to diff against; pass ?against=');
      against = prev.version;
    }
    return reply.type('text/plain; charset=utf-8').send(await store.diff(req.params.siteId, against, v));
  });
  f.post<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version/approve`, async (req) => {
    const body = parse(Approve, req.body);
    await store.approve(req.params.siteId, versionParam(req.params.version), body.approvedBy, body.notes);
    return { ok: true };
  });
  f.post<{ Params: { siteId: string; version: string } }>(`${PREFIX}/skills/:siteId/:version/reject`, async (req) => {
    const body = parse(Reject, req.body);
    await store.reject(req.params.siteId, versionParam(req.params.version), body.by, body.notes);
    return { ok: true };
  });

  // ---- runs ----
  f.post(`${PREFIX}/runs`, async (req, reply) => {
    const body = parse(RunBody, req.body);
    for (const id of body.siteIds ?? []) if (!(await repo.getSite(id))) throw new NotFoundError(`site ${id}`);
    const { runId } = await orchestrator.startRun({ trigger: 'api', siteIds: body.siteIds, dryRun: body.dryRun, force: body.force });
    return reply.code(202).send({ runId });
  });
  f.get(`${PREFIX}/runs`, async (req) => repo.listRuns(parse(RunsQuery, req.query).limit ?? 20));
  f.get<{ Params: { id: string } }>(`${PREFIX}/runs/:id`, async (req) => {
    const r = await repo.getRun(req.params.id);
    if (!r) throw new NotFoundError(`run ${req.params.id}`);
    return r;
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/runs/:id/stop`, async (req, reply) => {
    await orchestrator.stopRun(req.params.id, who.get(req)?.name);
    return reply.code(202).send({ runId: req.params.id, stopping: true });
  });
  f.post<{ Params: { id: string } }>(`${PREFIX}/runs/:id/restart`, async (req, reply) =>
    reply.code(202).send(await orchestrator.restartRun(req.params.id, who.get(req)?.name)));

  // ---- projects ----
  f.get(`${PREFIX}/projects`, async (req) => repo.queryProjects(parse(ProjectQuery, req.query)));
  // ---- Ask AI: LLM selection of projects for a free-text need ----
  f.post(`${PREFIX}/projects/select/estimate`, async (req) => {
    const body = parse(SelectBody.extend({ prompt: z.string().max(2000).optional() }), req.body);
    const rows = await selector.candidates(body.filter ?? {}, body.ids);
    return { ...selector.estimate(rows), budget: await selector.budget() };
  });
  f.post(`${PREFIX}/projects/select`, async (req) => {
    const body = parse(SelectBody, req.body);
    const rows = await selector.candidates(body.filter ?? {}, body.ids);
    // Stop paying for batches nobody will read when the caller hangs up.
    const gone = new AbortController();
    const onClose = () => gone.abort(Object.assign(new Error('client disconnected'), { name: 'AbortError' }));
    req.raw.socket?.once('close', onClose);
    try {
      const result = await selector.select(body.prompt, rows, { caller: who.get(req)!.name, requestId: req.id, signal: gone.signal });
      return { ...result, requestId: req.id };
    } finally { req.raw.socket?.off('close', onClose); }
  });

  f.get(`${PREFIX}/projects/export`, async (req, reply) => {
    const q = parse(ProjectQuery, req.query);
    reply.header('content-disposition', 'attachment; filename="projects.csv"');
    return reply.type('text/csv; charset=utf-8').send(await repo.exportCsv(q));
  });

  // ---- review ----
  f.get<{ Querystring: { site?: string; resolved?: string } }>(`${PREFIX}/review`, async (req) =>
    (await repo.listReview({ site: req.query.site ? SiteIdSchema.parse(req.query.site) : undefined, resolved: req.query.resolved === 'true' }))
      .map((r) => ({ ...r, resolved: !!r.resolved, payload: r.payload ? JSON.parse(r.payload) : null })));
  f.post<{ Params: { id: string } }>(`${PREFIX}/review/:id/resolve`, async (req) => {
    const body = parse(ResolveReview, req.body);
    const r = await repo.getReview(parse(IdParam, req.params).id);
    if (!r) throw new NotFoundError(`review ${req.params.id}`);
    if (r.resolved) throw new ValidationError('review item already resolved');
    if (body.action === 'accept') {
      const payload = r.payload ? JSON.parse(r.payload) : {};
      const norm = normalizeFields({ related_url: r.url, ...(payload.fields ?? {}), ...(body.fields ?? {}) });
      const invalid = validateMandatory(norm);
      if (invalid) throw new ValidationError(invalid);
      const hash = dedupHash(r.site_id!, norm.project_name!, norm.related_url!);
      const outcome = await repo.upsertProject({ ...norm, project_name: norm.project_name!, related_url: norm.related_url!, dedup_hash: hash },
        { runId: r.run_id ?? 'review', siteId: r.site_id! });
      await repo.resolveReview(r.id);
      return { ok: true, outcome, dedup_hash: hash };
    }
    await repo.resolveReview(r.id);
    return { ok: true };
  });

  // ---- attention ----
  f.get<{ Querystring: { resolved?: string } }>(`${PREFIX}/attention`, async (req) => repo.listAttention(req.query.resolved === 'true'));
  f.post<{ Params: { id: string } }>(`${PREFIX}/attention/:id/resolve`, async (req) => {
    parse(By, req.body);
    const a = await repo.getAttention(parse(IdParam, req.params).id);
    if (!a) throw new NotFoundError(`attention item ${req.params.id}`);
    await repo.resolveAttention(a.id);
    return { ok: true };
  });

  // ---- usage ----
  f.get(`${PREFIX}/usage`, async (req) => {
    const rows = await repo.usage(parse(UsageQuery, req.query)) as { input_tokens: number; output_tokens: number; cost_usd: number; calls: number }[];
    const totals = rows.reduce((t, r) => ({
      calls: t.calls + r.calls, input_tokens: t.input_tokens + (r.input_tokens ?? 0), output_tokens: t.output_tokens + (r.output_tokens ?? 0),
      cost_usd: Math.round((t.cost_usd + (r.cost_usd ?? 0)) * 1e6) / 1e6,
    }), { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 });
    return { rows, totals };
  });

  // ---- topics (Trending projects): read-only, never throws, answers with no topics when off or failing ----
  registerTopicRoutes(f, app);

  return f;
}

export type { FastifyRequest };
