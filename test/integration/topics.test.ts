/**
 * Topics (Trending projects) are an additional feature only: these tests check the isolation rules I2 to I5 and the
 * off switch from Propper's docs/trending-projects.md, plus the topics themselves. I1 (own container) is in
 * docker-compose.yml.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.js';
import type { ScraperConfig } from '../../src/config/schema.js';
import { dedupHash } from '../../src/extract/dedup.js';
import { silentLogger } from '../../src/log/logger.js';
import { normalize } from '../../src/topics/cluster.js';
import type { Embedder } from '../../src/topics/embed.js';
import { runTopicJob } from '../../src/topics/job.js';
import { TopicNamer } from '../../src/topics/naming.js';
import { runTopicMigrations } from '../../src/topics/store.js';
import { makeTestApp, testConfig, type TestApp } from '../helpers/app.js';

const KEY = { 'x-api-key': 'test-key' };
let closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; delete process.env.TOPICS_ENABLED; });

/** Fake embedder: a direction per subject word, so calls about the same subject land together. No download. */
const SUBJECTS = ['health', 'arts', 'road'];
function fakeEmbedder(o: { fail?: boolean } = {}): Embedder & { calls: number } {
  const e = {
    model: 'fake-model',
    calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      if (o.fail) throw new Error('model download failed');
      return texts.map((t, n) => {
        const v = Array.from({ length: 8 }, (_, i) => ((t.length * 31 + i * 17 + n) % 13) / 400);
        SUBJECTS.forEach((s, i) => { if (t.toLowerCase().includes(s)) v[i * 2] += 1; });
        return normalize(v);
      });
    },
  };
  return e;
}

const respond = (req: { schemaName: string; user: string }) => {
  if (req.schemaName !== 'topic_name') throw new Error(`unexpected ${req.schemaName}`);
  const s = SUBJECTS.find((x) => req.user.toLowerCase().includes(x)) ?? 'misc';
  return { name: `${s} work` };
};

const CALLS = [
  ...['Maternal health clinics', 'Child health services', 'Health worker training', 'Rural health centres', 'Health data systems', 'Community health outreach'].map((n) => ({ n, sector: 'Health' })),
  ...['Arts exchange programme', 'Public arts festival', 'Arts education grants', 'Youth arts residencies', 'Folk arts archive', 'Arts venues upgrade'].map((n) => ({ n, sector: 'Arts' })),
  ...['Road safety audit', 'Rural road upgrade', 'Road maintenance plan', 'Urban road design', 'Road bridge repair', 'Road freight study'].map((n) => ({ n, sector: 'Transport' })),
];

async function setup(patch: (c: ScraperConfig) => void = () => undefined): Promise<{ app: TestApp; f: Awaited<ReturnType<typeof buildServer>> }> {
  const app = await makeTestApp({ config: testConfig((c) => { c.topics.minTopicSize = 3; patch(c); }), respond: respond as never });
  for (const c of CALLS) {
    const url = `https://example.org/${encodeURIComponent(c.n)}`;
    await app.repo.upsertProject({ project_name: c.n, sector: c.sector, location: 'Kenya', related_url: url, expertise: null, consultant_type: null,
      engagement_period_months: null, published_date: null, deadline: '2027-03-01', dedup_hash: dedupHash('adb_cms', c.n, url) } as never, { runId: 'seed', siteId: 'adb_cms' });
  }
  // Only the health calls are new this week; the rest were first found a month ago.
  await app.db.pool.query(`UPDATE projects SET scraped_at = $1 WHERE sector <> 'Health'`, [new Date(Date.now() - 30 * 86_400_000).toISOString()]);
  const f = await buildServer(app, { resolveHost: async () => ['93.184.216.34'] });
  closers.push(() => f.close());
  return { app, f };
}

const deps = (app: TestApp, o: { embedder?: Embedder; dailyUsd?: number } = {}) => ({
  db: app.db, logger: silentLogger(), minTopicSize: 3, k: 3,
  embedder: o.embedder ?? fakeEmbedder(),
  namer: new TopicNamer({ llm: app.llm, repo: app.repo, dailyUsd: o.dailyUsd ?? 1 }),
});
const get = async (f: Awaited<ReturnType<typeof buildServer>>, url: string) => {
  const r = await f.inject({ method: 'GET', url, headers: KEY });
  return { status: r.statusCode, body: r.json() };
};

describe('topics: the feature', () => {
  it('groups the calls, names them, and ranks them by new this week', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    const r = await runTopicJob(deps(app), 'refit');
    expect(r).toMatchObject({ kind: 'refit', calls: 18, topics: 3 });

    const { status, body } = await get(f, '/api/v1/topics');
    expect(status).toBe(200);
    expect(body.topics.map((t: { name: string }) => t.name)).toEqual(['Health work', expect.any(String), expect.any(String)]);
    expect(body.topics[0]).toMatchObject({ namedBy: 'ai', size: 6, newThisWeek: 6 });
    expect(body.topics[1].newThisWeek).toBe(0);
    expect(body.topics[0].keywords.length).toBeGreaterThan(0);
    expect(body.fittedAt).toEqual(expect.any(String));

    const page = await get(f, `/api/v1/topics/${body.topics[0].id}/projects?limit=4`);
    expect(page.body.total).toBe(6);
    expect(page.body.items).toHaveLength(4);
    expect(page.body.items[0]).toEqual({ id: expect.any(Number), firstSeen: expect.any(String) });
  });

  it('puts a newly found call into its topic on the daily assign, and keeps topic ids', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    const before = (await get(f, '/api/v1/topics')).body.topics as { id: number; name: string }[];
    const url = 'https://example.org/new-road';
    await app.repo.upsertProject({ project_name: 'Mountain road widening', sector: 'Transport', location: 'Nepal', related_url: url, expertise: null,
      consultant_type: null, engagement_period_months: null, published_date: null, deadline: '2027-04-01', dedup_hash: dedupHash('adb_cms', 'road', url) } as never, { runId: 'seed2', siteId: 'adb_cms' });
    const r = await runTopicJob(deps(app), 'assign');
    expect(r).toMatchObject({ kind: 'assign', calls: 1, assigned: 1 });
    const after = (await get(f, '/api/v1/topics')).body.topics as { id: number; name: string; newThisWeek: number }[];
    const road = after.find((t) => /road/i.test(t.name))!;
    expect(road.newThisWeek).toBe(1);
    expect(after.map((t) => t.id).sort()).toEqual(before.map((t) => t.id).sort());

    await runTopicJob(deps(app), 'refit'); // a re-fit on the same calls keeps every id and name
    const again = (await get(f, '/api/v1/topics')).body.topics as { id: number; name: string }[];
    expect(again.map((t) => `${t.id}:${t.name}`).sort()).toEqual(after.map((t) => `${t.id}:${t.name}`).sort());
  });

  it('turns an assign into the first re-fit when there are no topics yet', async () => {
    const { app } = await setup();
    await runTopicMigrations(app.db);
    expect(await runTopicJob(deps(app), 'assign')).toMatchObject({ kind: 'refit', topics: 3 });
  });
});

describe('topics: isolation', () => {
  it('I3: GET /projects is the same with or without topics', async () => {
    const { app, f } = await setup();
    const before = await get(f, '/api/v1/projects?status=active&limit=1000');
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    const after = await get(f, '/api/v1/projects?status=active&limit=1000');
    expect(after).toEqual(before);
    expect(JSON.stringify(after.body)).not.toContain('topic');
  });

  it('I4: the scraper starts and answers with no topic tables; /topics then has no topics', async () => {
    const { f } = await setup(); // makeTestApp never creates topic tables
    expect((await get(f, '/api/v1/health')).status).toBe(200);
    const t = await get(f, '/api/v1/topics');
    expect(t).toEqual({ status: 200, body: { fittedAt: null, assignedAt: null, topics: [], notGrouped: { size: 0, newThisWeek: 0 } } });
    expect((await get(f, '/api/v1/topics/1/projects')).body).toEqual({ items: [], total: 0 });
  });

  it('I4, I6: broken topic tables answer 200 with no topics, and every other endpoint still works', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    await app.db.pool.query('ALTER TABLE topic_members RENAME COLUMN topic_id TO broken');
    expect((await get(f, '/api/v1/topics')).body.topics).toEqual([]);
    expect((await get(f, '/api/v1/topics/1/projects')).status).toBe(200);
    expect((await get(f, '/api/v1/projects?status=active')).body.total).toBe(18);
    expect((await get(f, '/api/v1/runs')).status).toBe(200);
  });

  it('a failed job is recorded, the last good topics stay, and the calls are untouched', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    const good = (await get(f, '/api/v1/topics')).body.topics;
    const url = 'https://example.org/x';
    await app.repo.upsertProject({ project_name: 'Arts and health centre', sector: 'Arts', location: 'Kenya', related_url: url, expertise: null,
      consultant_type: null, engagement_period_months: null, published_date: null, deadline: '2027-04-01', dedup_hash: dedupHash('adb_cms', 'x', url) } as never, { runId: 'seed3', siteId: 'adb_cms' });
    await expect(runTopicJob(deps(app, { embedder: fakeEmbedder({ fail: true }) }), 'refit')).rejects.toThrow('model download failed');
    expect((await get(f, '/api/v1/topics')).body.topics).toEqual(good);
    const runs = (await app.db.pool.query<{ status: string; error: string | null }>('SELECT status, error FROM topic_runs ORDER BY started_at')).rows;
    expect(runs.at(-1)).toEqual({ status: 'failed', error: 'model download failed' });
    expect((await get(f, '/api/v1/projects?status=active')).body.total).toBe(19);
  });

  it('I2: a topics job never touches scraper runs', async () => {
    const { app } = await setup();
    await app.db.pool.query(`INSERT INTO runs (id, trigger, dry_run, started_at, status) VALUES ('r-live', 'cron', 0, $1, 'running')`, [new Date().toISOString()]);
    const before = (await app.db.pool.query('SELECT * FROM runs ORDER BY id')).rows;
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    expect((await app.db.pool.query('SELECT * FROM runs ORDER BY id')).rows).toEqual(before);
  });

  it('I5: over its own cap, topics keep keyword names, and the spend is apart from Ask AI', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app, { dailyUsd: 0 }), 'refit');
    const topics = (await get(f, '/api/v1/topics')).body.topics as { namedBy: string; name: string; keywords: string[] }[];
    expect(topics.every((t) => t.namedBy === 'keywords' && t.name === t.keywords.join(' · '))).toBe(true);
    expect(app.transport.calls).toHaveLength(0);

    await runTopicJob(deps(app, { dailyUsd: 1 }), 'refit'); // names the keyword-named topics now
    expect(app.transport.calls.length).toBeGreaterThan(0);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    expect(await app.repo.llmSpendSince(since, 'select:')).toBe(0);
    expect(await app.repo.llmSpendSince(since, 'topics:')).toBeGreaterThan(0);
  });

  it('off switch: TOPICS_ENABLED=false answers with no topics', async () => {
    const { app, f } = await setup();
    await runTopicMigrations(app.db);
    await runTopicJob(deps(app), 'refit');
    process.env.TOPICS_ENABLED = 'false';
    expect((await get(f, '/api/v1/topics')).body.topics).toEqual([]);
    expect((await get(f, '/api/v1/projects?status=active')).body.total).toBe(18);
  });
});
