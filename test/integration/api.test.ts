import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.js';
import { EXPECTED_COLUMNS } from '../../src/config/context.js';
import { TargetScraperClient } from '../../clients/target-scraper-client/index.js';
import { adbPages, makeTestApp, type TestApp } from '../helpers/app.js';
import { classifyFromPrompt } from '../helpers/llm.js';

const H = { 'x-api-key': 'test-key' };
let closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });

async function server(app: TestApp) {
  const f = await buildServer(app, { resolveHost: async () => ['93.184.216.34'] }); // public address; no real DNS in tests
  closers.push(() => f.close());
  return f;
}

const listingProposal = {
  item_selector: 'table.results tbody tr', sort: 'newest_first',
  pagination: { type: 'next_button', selector: 'a.next', url_param_name: null, url_param_start: null },
  fields: {
    project_name: { selector: 'td:nth-child(2) a', attr: 'text', formats: [] },
    related_url: { selector: 'td:nth-child(2) a', attr: 'href', formats: [] },
    location: { selector: 'td:nth-child(3)', attr: 'text', formats: [] },
    deadline: { selector: 'td:nth-child(5)', attr: 'text', formats: ['dd MMM yyyy'] },
    published_date: { selector: '', attr: '', formats: [] }, sector: { selector: '', attr: '', formats: [] }, expertise: { selector: '', attr: '', formats: [] }, consultant_type: { selector: 'td:nth-child(4)', attr: 'text', formats: [] }, engagement_period_months: { selector: '', attr: '', formats: [] },
  },
  detail_open: 'when_needed', content_selector: 'main', landmark_selector: 'table.results', landmark_text: 'Consulting Opportunities', notes: 'tabular listing',
};

async function discoveryApp() {
  const pages = {
    ...adbPages(),
    'https://cms.adb.org': '<html><body><main><h1>ADB CMS</h1><a href="/about">About</a><a href="/consulting?page=1">Consulting Opportunities</a><a href="/login">Login</a></main></body></html>',
  };
  let hop = 0;
  return await makeTestApp({
    pages,
    respond: (req) => {
      if (req.schemaName === 'nav_decision') {
        hop++;
        return hop === 1
          ? { is_listing_page: false, action: 'follow_link', link_index: 1, reason: 'Consulting Opportunities link' }
          : { is_listing_page: true, action: 'done', link_index: null, reason: 'table of notices' };
      }
      if (req.schemaName === 'listing_proposal') return listingProposal;
      if (req.schemaName === 'batch_extract') return classifyFromPrompt(req.user);
      throw new Error(`unexpected ${req.schemaName}`);
    },
  });
}

describe('REST API contract (F16)', () => {
  it('health is public; everything else needs a valid key (401)', async () => {
    const f = await server(await makeTestApp());
    const h = await f.inject({ method: 'GET', url: '/api/v1/health' });
    expect(h.statusCode).toBe(200);
    expect(h.json()).toMatchObject({ status: 'ok', db: 'ok', browser: 'ok' });
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites' })).statusCode).toBe(401);
    const bad = await f.inject({ method: 'GET', url: '/api/v1/sites', headers: { 'x-api-key': 'wrong' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid x-api-key' } });
    expect((await f.inject({ method: 'GET', url: '/api/v1/docs/json' })).statusCode).toBe(200);
  });

  it('sites CRUD + validation + reset-status', async () => {
    const f = await server(await makeTestApp());
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites', headers: H })).json()).toHaveLength(2);
    const created = await f.inject({ method: 'POST', url: '/api/v1/sites', headers: H, payload: { id: 'new_site', name: 'New', entryUrl: 'https://n.org' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: 'new_site', status: 'new', auth: 'none' });
    expect((await f.inject({ method: 'POST', url: '/api/v1/sites', headers: H, payload: { id: 'new_site', name: 'New', entryUrl: 'https://n.org' } })).statusCode).toBe(409);
    const invalid = await f.inject({ method: 'POST', url: '/api/v1/sites', headers: H, payload: { id: 'Bad Id', name: '', entryUrl: 'nope' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION');
    const formNoRef = await f.inject({ method: 'POST', url: '/api/v1/sites', headers: H, payload: { id: 'form_site', name: 'F', entryUrl: 'https://f.org', auth: 'form' } });
    expect(formNoRef.statusCode).toBe(400);
    const put = await f.inject({ method: 'PUT', url: '/api/v1/sites/new_site', headers: H, payload: { enabled: false } });
    expect(put.json().enabled).toBe(false);
    expect((await f.inject({ method: 'PUT', url: '/api/v1/sites/missing', headers: H, payload: {} })).statusCode).toBe(404);
    const reset = await f.inject({ method: 'POST', url: '/api/v1/sites/new_site/reset-status', headers: H });
    expect(reset.json().status).toBe('new');
  });

  it('discovery → draft with dry-run report → one attention item per site → approve → run → projects/export', async () => {
    const app = await discoveryApp();
    const f = await server(app);
    const d = await f.inject({ method: 'POST', url: '/api/v1/sites/adb_cms/discover', headers: H });
    expect(d.statusCode).toBe(202);
    await app.orchestrator.waitForRun(d.json().runId);
    expect((await app.repo.queryProjects({ status: 'all' })).total).toBe(0); // discovery never writes projects

    const attention = (await f.inject({ method: 'GET', url: '/api/v1/attention', headers: H })).json();
    expect(attention.filter((a: { site_id: string }) => a.site_id === 'adb_cms')).toHaveLength(1);
    expect(attention[0].kind).toBe('skill_awaiting_approval');

    const versions = (await f.inject({ method: 'GET', url: '/api/v1/skills/adb_cms', headers: H })).json();
    expect(versions[0]).toMatchObject({ version: 1, status: 'draft', origin: 'discovery' });
    const v1 = (await f.inject({ method: 'GET', url: '/api/v1/skills/adb_cms/1', headers: H })).json();
    expect(v1.yaml).toMatch(/item_selector: table\.results tbody tr/);
    expect(v1.dry_run_report.counts).toMatchObject({ seen: 7, included: 4, excluded: 2, expired: 1 });
    expect(v1.dry_run_report.sample_rows[0]).toHaveProperty('dedup_hash');
    expect(v1.dry_run_report.fill_rate.project_name).toBe(1);
    expect(v1.dry_run_report.known_items_for_confirmation.length).toBeGreaterThan(0);
    expect(v1.dry_run_report.fixtures_saved.some((p: string) => p.endsWith('listing_p1.html'))).toBe(true);
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites', headers: H })).json().find((s: { id: string }) => s.id === 'adb_cms').status).toBe('needs_approval');

    expect((await f.inject({ method: 'POST', url: '/api/v1/skills/adb_cms/1/approve', headers: H, payload: {} })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/api/v1/skills/adb_cms/1/approve', headers: H, payload: { approvedBy: 'raja' } })).statusCode).toBe(200);
    expect((await f.inject({ method: 'GET', url: '/api/v1/attention', headers: H })).json()).toHaveLength(0);

    await app.repo.acquireLock('someone-else', 60_000);
    const busy = await f.inject({ method: 'POST', url: '/api/v1/runs', headers: H, payload: {} });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.code).toBe('RUN_IN_PROGRESS');
    await app.repo.releaseLock('someone-else');
    const r = await f.inject({ method: 'POST', url: '/api/v1/runs', headers: H, payload: { siteIds: ['adb_cms'] } });
    expect(r.statusCode).toBe(202);
    await app.orchestrator.waitForRun(r.json().runId);
    const run = (await f.inject({ method: 'GET', url: `/api/v1/runs/${r.json().runId}`, headers: H })).json();
    expect(run.status).toBe('completed');
    expect(run.summary.totals.new).toBe(4);
    expect((await f.inject({ method: 'GET', url: '/api/v1/runs?limit=5', headers: H })).json()).toHaveLength(2);

    const projects = (await f.inject({ method: 'GET', url: '/api/v1/projects?limit=2', headers: H })).json();
    expect(projects.total).toBe(4);
    expect(projects.items).toHaveLength(2);
    expect(Object.keys(projects.items[0])).toEqual([...EXPECTED_COLUMNS]);
    const filtered = (await f.inject({ method: 'GET', url: '/api/v1/projects?sector=Gender', headers: H })).json();
    expect(filtered.total).toBe(1);
    const csv = await f.inject({ method: 'GET', url: '/api/v1/projects/export?format=csv', headers: H });
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body.split('\n')[0]).toBe(EXPECTED_COLUMNS.join(','));

    const usage = (await f.inject({ method: 'GET', url: '/api/v1/usage?site=adb_cms', headers: H })).json();
    expect(usage.totals.calls).toBeGreaterThan(0);
    const audit = (await app.repo.listAudit()).filter((a) => a.event === 'api_call');
    // The key decides the actor; the name sent in the body is kept as onBehalfOf.
    expect(audit.every((a) => a.actor === 'admin')).toBe(true);
    expect(JSON.stringify(audit)).toContain('raja');
    expect(JSON.stringify(audit)).not.toContain('test-key');
  });

  it('skills diff/reject + review accept/dismiss + attention resolve', async () => {
    const app = await makeTestApp();
    const f = await server(app);
    await app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    await app.store.saveDraft('adb_cms', { ...(await app.store.latestApproved('adb_cms'))!.skill, notes: 'v2' }, 'manual', null);
    const diff = await f.inject({ method: 'GET', url: '/api/v1/skills/adb_cms/2/diff?against=1', headers: H });
    expect(diff.headers['content-type']).toMatch(/text\/plain/);
    expect(diff.body).toMatch(/\+notes: v2/);
    expect((await f.inject({ method: 'GET', url: '/api/v1/skills/adb_cms/9', headers: H })).statusCode).toBe(404);
    expect((await f.inject({ method: 'POST', url: '/api/v1/skills/adb_cms/2/reject', headers: H, payload: { by: 'raja', notes: 'no' } })).statusCode).toBe(200);
    expect((await app.store.list('adb_cms')).find((v) => v.version === 2)!.status).toBe('retired');

    const id = await app.repo.addReview({ runId: 'r', siteId: 'adb_cms', url: 'https://cms.adb.org/notice/1', reason: 'low_confidence', payload: { fields: { project_name: 'Some consulting job' } } });
    const id2 = await app.repo.addReview({ runId: 'r', siteId: 'adb_cms', url: null, reason: 'parse_error', payload: {} });
    expect((await f.inject({ method: 'GET', url: '/api/v1/review', headers: H })).json()).toHaveLength(2);
    const acc = await f.inject({ method: 'POST', url: `/api/v1/review/${id}/resolve`, headers: H, payload: { by: 'raja', action: 'accept', fields: { deadline: '20 Feb 2027' } } });
    expect(acc.json()).toMatchObject({ ok: true, outcome: 'new' });
    expect((await app.repo.queryProjects()).items[0]).toMatchObject({ project_name: 'Some consulting job', deadline: '2027-02-20' });
    const bad = await f.inject({ method: 'POST', url: `/api/v1/review/${id2}/resolve`, headers: H, payload: { by: 'raja', action: 'accept' } });
    expect(bad.statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: `/api/v1/review/${id2}/resolve`, headers: H, payload: { by: 'raja', action: 'dismiss' } })).statusCode).toBe(200);

    const aid = await app.repo.upsertAttention('drift_stopped', 'adb_cms', null, 'x');
    expect((await f.inject({ method: 'POST', url: `/api/v1/attention/${aid}/resolve`, headers: H, payload: { by: 'raja' } })).statusCode).toBe(200);
    expect((await f.inject({ method: 'GET', url: '/api/v1/attention?resolved=true', headers: H })).json().length).toBeGreaterThan(0);
  });

  it('host client can trigger a run and read projects (F19)', async () => {
    const app = await makeTestApp({ pages: adbPages() });
    await app.approveSkillFile('adb_cms', 'adb_cms/skill.yaml');
    const f = await server(app);
    await f.listen({ port: 0, host: '127.0.0.1' });
    const client = new TargetScraperClient({ baseUrl: `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`, apiKey: 'test-key' });
    expect((await client.health()).status).toBe('ok');
    const { runId } = await client.runNow({ siteIds: ['adb_cms'] });
    const run = await client.waitForRun(runId, { intervalMs: 50 });
    expect(run.status).toBe('completed');
    expect((await client.listProjects()).total).toBe(4);
    expect((await client.exportCsv()).split('\n')[0]).toBe(EXPECTED_COLUMNS.join(','));
    expect(await client.getAttention()).toEqual([]);
    await expect(new TargetScraperClient({ baseUrl: `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`, apiKey: 'nope' }).listProjects())
      .rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
  });
});
