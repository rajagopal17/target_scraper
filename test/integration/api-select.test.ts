import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.js';
import type { ScraperConfig } from '../../src/config/schema.js';
import { dedupHash } from '../../src/extract/dedup.js';
import { makeTestApp, testConfig } from '../helpers/app.js';

const READ = 'r'.repeat(40), RUN = 'u'.repeat(40), RUN2 = 'v'.repeat(40);
const KEYS = `reporting:read:${READ};pipeline:run:${RUN};other:run:${RUN2}`;
const as = (k: string) => ({ 'x-api-key': k });
let closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });

const PROJECTS = [
  { project_name: 'Maternal health programme evaluation', sector: 'Health', location: 'Kenya', deadline: '2027-01-20' },
  { project_name: 'Road construction supervision', sector: 'Transport', location: 'India', deadline: '2027-02-01' },
  { project_name: 'Newborn and maternal care training', sector: 'Health', location: 'Nepal', deadline: '2027-01-10' },
];

/** Fake model: matches lines mentioning "maternal"; also tries an id it was never sent and a duplicate. */
function respond(req: { schemaName: string; user: string }) {
  if (req.schemaName !== 'project_selection') throw new Error(`unexpected ${req.schemaName}`);
  const ids = req.user.split('\n').filter((l) => /maternal/i.test(l)).map((l) => Number(l.split(' | ')[0])).filter(Number.isFinite);
  return { matches: [...ids.map((id, i) => ({ id, score: i === 0 ? 2 : 3, reason: 'Maternal | care\nfit' })), { id: 99999, score: 3, reason: 'invented' }, ...(ids[0] ? [{ id: ids[0], score: 1, reason: 'dup' }] : [])] };
}

async function setup(patch: (c: ScraperConfig) => void = () => undefined, resp: typeof respond = respond) {
  const config = testConfig(patch);
  const app = await makeTestApp({ config, extraApiKeys: KEYS, respond: resp as never });
  for (const p of PROJECTS) {
    const url = `https://example.org/${encodeURIComponent(p.project_name)}`;
    await app.repo.upsertProject({ ...p, related_url: url, expertise: null, consultant_type: null, engagement_period_months: null, published_date: null, dedup_hash: dedupHash('adb_cms', p.project_name, url) } as never, { runId: 'seed', siteId: 'adb_cms' });
  }
  const f = await buildServer(app, { resolveHost: async () => ['93.184.216.34'] });
  closers.push(() => f.close());
  return { f, app };
}
const select = (f: Awaited<ReturnType<typeof setup>>['f'], key: string, payload: unknown) =>
  f.inject({ method: 'POST', url: '/api/v1/projects/select', headers: as(key), payload: payload as object });

describe('POST /projects/select (Ask AI)', () => {
  it('returns only real, deduplicated matches with the project rows, sorted by score, and logs usage', async () => {
    const { f } = await setup();
    const r = await select(f, RUN, { prompt: 'maternal care' });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.considered).toBe(3);
    expect(body.matches.map((m: { project: { project_name: string } }) => m.project.project_name).sort()).toEqual([PROJECTS[0].project_name, PROJECTS[2].project_name].sort());
    expect(body.matches.some((m: { id: number }) => m.id === 99999)).toBe(false);
    expect(body.matches[0].score).toBeGreaterThanOrEqual(body.matches[1].score);
    expect(body.matches[0].reason).toBe('Maternal care fit'); // flattened
    expect(body.costUsd).toBeGreaterThan(0);
    expect(body.budget.spent24hUsd).toBeGreaterThan(0);
    expect(body.requestId).toBeTruthy();
    const usage = (await f.inject({ method: 'GET', url: '/api/v1/usage', headers: as(READ) })).json();
    expect(usage.rows.some((u: { purpose: string; site_id: string }) => u.purpose === 'project_select' && u.site_id === 'api')).toBe(true);
  });

  it('read keys may estimate but not select; filters and ids narrow the rows', async () => {
    const { f, app } = await setup();
    expect((await select(f, READ, { prompt: 'x' })).statusCode).toBe(403);
    const est = await f.inject({ method: 'POST', url: '/api/v1/projects/select/estimate', headers: as(READ), payload: { filter: { sector: 'Health' } } });
    expect(est.statusCode).toBe(200);
    expect(est.json()).toMatchObject({ rows: 2, batches: 1 });
    expect(est.json().usd).toBeGreaterThan(0);
    const id = ((await app.repo.queryProjects({ q: 'Road' })).items[0]).id;
    const narrowed = await select(f, RUN, { prompt: 'maternal', ids: [id] });
    expect(narrowed.json().considered).toBe(1);
    expect(narrowed.json().matches).toEqual([]);
  });

  it('daily USD cap is checked before any model call', async () => {
    const { f, app } = await setup((c) => { c.api.select.dailyUsd = 0.000001; });
    const r = await select(f, RUN, { prompt: 'maternal' });
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe('SELECT_BUDGET_EXCEEDED');
    expect(app.transport.calls.length).toBe(0);
  });

  it('refuses when the row cap is passed, when disabled, or when the model has no price', async () => {
    let { f } = await setup((c) => { c.api.select.maxRows = 2; });
    const big = await select(f, RUN, { prompt: 'maternal' });
    expect(big.statusCode).toBe(400);
    expect(big.json().error.message).toMatch(/narrow the filter/);
    ({ f } = await setup((c) => { c.api.select.enabled = false; }));
    expect((await select(f, RUN, { prompt: 'maternal' })).statusCode).toBe(503);
    ({ f } = await setup((c) => { c.llm.pricing = {}; }));
    const unpriced = await select(f, RUN, { prompt: 'maternal' });
    expect(unpriced.statusCode).toBe(503);
    expect(unpriced.json().error.message).toMatch(/no price/);
  });

  it('validates the body strictly', async () => {
    const { f } = await setup();
    expect((await select(f, RUN, { prompt: '' })).statusCode).toBe(400);
    expect((await select(f, RUN, { prompt: 'x'.repeat(2001) })).statusCode).toBe(400);
    expect((await select(f, RUN, { prompt: 'x', model: 'gpt-5' })).statusCode).toBe(400);
    expect((await select(f, RUN, { prompt: 'x', filter: { limit: 5 } })).statusCode).toBe(400);
    expect((await select(f, RUN, { prompt: 'x', filter: { site: '../x' } })).statusCode).toBe(400);
  });

  it('hourly per-key limit applies to selections', async () => {
    const { f } = await setup((c) => { c.api.rateLimit.selectsPerHour = 1; });
    expect((await select(f, RUN, { prompt: 'maternal' })).statusCode).toBe(200);
    expect((await select(f, RUN, { prompt: 'maternal' })).statusCode).toBe(429);
    expect((await select(f, RUN2, { prompt: 'maternal' })).statusCode).toBe(200);
  });

  it('a model failure is a generic 502; no provider detail leaks', async () => {
    const { f } = await setup(() => undefined, (() => 'not json at all') as never);
    const r = await select(f, RUN, { prompt: 'maternal' });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: { code: 'LLM_ERROR', message: 'the language model call failed; see the server logs' } });
  });

  it('one selection per key at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { f } = await setup(() => undefined, (async (req: { schemaName: string; user: string }) => { await gate; return respond(req); }) as never);
    const first = select(f, RUN, { prompt: 'maternal' });
    await new Promise((r) => setTimeout(r, 20));
    const second = await select(f, RUN, { prompt: 'maternal' });
    expect(second.statusCode).toBe(409);
    release();
    expect((await first).statusCode).toBe(200);
  });
});
