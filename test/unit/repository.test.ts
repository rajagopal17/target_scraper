import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { EXPECTED_COLUMNS } from '../../src/config/context.js';
import { dropSchema, openDb, runMigrations } from '../../src/db/db.js';
import { migrateSqlite } from '../../src/db/migrate-sqlite.js';
import { Repository } from '../../src/db/repository.js';
import { dedupHash } from '../../src/extract/dedup.js';
import { RunInProgressError } from '../../src/core/errors.js';
import type { ProjectRecord } from '../../src/core/types.js';
import { testDatabaseUrl, testRepo, testSchema } from '../helpers/app.js';

async function repo(): Promise<Repository> {
  const r = await testRepo();
  await r.seedSite({ id: 's1', name: 'S1', entryUrl: 'https://s1.org', auth: 'none', attachments: false, enabled: true });
  return r;
}

const rec = (over: Partial<ProjectRecord> = {}): ProjectRecord => {
  const base = {
    project_name: 'Gender assessment, "phase 2"', related_url: 'https://s1.org/p/1', location: 'India', sector: 'Gender',
    expertise: 'gender, M&E', consultant_type: 'individual' as const, engagement_period_months: 6,
    published_date: '2026-11-01', deadline: '2027-01-15', ...over,
  };
  return { ...base, dedup_hash: over.dedup_hash ?? dedupHash('s1', base.project_name, base.related_url) };
};

describe('repository (F4, Postgres)', () => {
  it('migrations are idempotent', async () => {
    const db = await openDb(testDatabaseUrl(), { schema: testSchema(), max: 2 });
    try {
      expect(await runMigrations(db)).toEqual(['001_init.sql', '002_sessions.sql']);
      expect(await runMigrations(db)).toEqual([]);
    } finally {
      await dropSchema(db);
      await db.close();
    }
  });

  it('seedSite inserts once', async () => {
    const r = await repo();
    expect(await r.seedSite({ id: 's1', name: 'again', entryUrl: 'https://s1.org', auth: 'none', attachments: false, enabled: true })).toBe(false);
    expect((await r.getSite('s1'))!.name).toBe('S1');
  });

  it('upsert: new → unchanged → updated with a version diff', async () => {
    const r = await repo();
    expect(await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' })).toBe('new');
    expect(await r.upsertProject(rec(), { runId: 'r2', siteId: 's1' })).toBe('unchanged');
    expect(await r.upsertProject(rec({ deadline: '2027-02-15' }), { runId: 'r3', siteId: 's1' })).toBe('updated');
    const v = await r.query<{ changed_fields: string }>('SELECT changed_fields FROM project_versions');
    expect(JSON.parse(v[0].changed_fields)).toEqual({ deadline: { old: '2027-01-15', new: '2027-02-15' } });
    expect((await r.query<{ n: number }>('SELECT COUNT(*) AS n FROM project_sources'))[0].n).toBe(3);
  });

  it('concurrent upserts of one project give exactly one "new"', async () => {
    const r = await repo();
    const out = await Promise.all([1, 2, 3, 4].map((i) => r.upsertProject(rec(), { runId: `r${i}`, siteId: 's1' })));
    expect(out.filter((o) => o === 'new')).toHaveLength(1);
    expect((await r.queryProjects({ status: 'all' })).total).toBe(1);
  });

  it('upsert is transactional (a failure leaves nothing behind)', async () => {
    const r = await repo();
    await expect(r.upsertProject(rec(), { runId: 'r1', siteId: 'missing_site' })).rejects.toThrow();
    expect((await r.queryProjects({ status: 'all' })).total).toBe(0);
  });

  it('markExpired sets status and never deletes rows', async () => {
    const r = await repo();
    await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    await r.upsertProject(rec({ project_name: 'Old one here', related_url: 'https://s1.org/p/2', deadline: '2026-01-01', dedup_hash: 'h2' }), { runId: 'r1', siteId: 's1' });
    expect(await r.markExpired('2026-12-01')).toBe(1);
    expect((await r.queryProjects()).total).toBe(1);
    expect((await r.queryProjects({ status: 'all' })).total).toBe(2);
  });

  it('text search is case-insensitive and treats % and _ literally', async () => {
    const r = await repo();
    await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    await r.upsertProject(rec({ project_name: '100% renewable_grid study', related_url: 'https://s1.org/p/3', dedup_hash: 'h3' }), { runId: 'r1', siteId: 's1' });
    expect((await r.queryProjects({ q: 'ASSESSMENT' })).total).toBe(1);
    expect((await r.queryProjects({ q: '100%' })).total).toBe(1);
    expect((await r.queryProjects({ q: '%' })).total).toBe(1);
    expect((await r.queryProjects({ q: 'e_grid' })).total).toBe(1);
    expect((await r.queryProjects({ q: 'e_g%d' })).total).toBe(0);
  });

  it('exportCsv header equals the context columns exactly and escapes values', async () => {
    const r = await repo();
    await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    let csv = '';
    for await (const chunk of await r.exportCsv()) csv += chunk;
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(EXPECTED_COLUMNS.join(','));
    expect(lines[1]).toContain('"Gender assessment, ""phase 2"""');
    expect(lines[1]).toContain('"gender, M&E"');
  });

  it('queryProjects returns only the 12 contract fields, with numbers as numbers', async () => {
    const r = await repo();
    await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    const { items, total } = await r.queryProjects();
    expect(Object.keys(items[0])).toEqual([...EXPECTED_COLUMNS]);
    expect(typeof total).toBe('number');
    expect(items[0].engagement_period_months).toBe(6);
  });

  it('run lock: second acquire fails, stale lock is taken over', async () => {
    const r = await repo();
    await r.acquireLock('a', 60_000);
    await expect(r.acquireLock('b', 60_000)).rejects.toBeInstanceOf(RunInProgressError);
    expect((await r.acquireLock('c', -1)).tookOver).toBe('a');
    await r.releaseLock('c');
    expect(await r.currentLock()).toBeNull();
  });

  it('run lock: concurrent acquires let exactly one through', async () => {
    const r = await repo();
    const res = await Promise.allSettled(['a', 'b', 'c', 'd'].map((id) => r.acquireLock(id, 60_000)));
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });

  it('attention items dedup on unresolved (kind, site, ref), null refs included', async () => {
    const r = await repo();
    const a = await r.upsertAttention('drift_stopped', 's1', null, 'one');
    const b = await r.upsertAttention('drift_stopped', 's1', null, 'two');
    expect(a).toBe(b);
    expect(await r.listAttention()).toHaveLength(1);
    expect((await r.listAttention())[0].message).toBe('two');
    await r.resolveAttention(a);
    expect(await r.upsertAttention('drift_stopped', 's1', null, 'three')).not.toBe(a);
  });

  it('LLM spend sums only the given run prefix', async () => {
    const r = await repo();
    const e = { siteId: 'api', purpose: 'x', provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0, promptHash: 'h' };
    await r.logLlmCall({ ...e, runId: 'select:1', costUsd: 0.25 });
    await r.logLlmCall({ ...e, runId: 'select:2', costUsd: 0.5 });
    await r.logLlmCall({ ...e, runId: 'run-1', costUsd: 9 });
    expect(await r.llmSpendSince('2000-01-01', 'select:')).toBeCloseTo(0.75);
    expect(await r.countLlmCalls('select:1')).toBe(1);
  });

  it('session blobs round-trip as bytes', async () => {
    const r = await repo();
    const blob = Buffer.from([0, 1, 2, 250, 255]);
    await r.putSessionBlob('s1', blob);
    expect(await r.getSessionBlob('s1')).toEqual(blob);
    await r.putSessionBlob('s1', Buffer.from([9]));
    expect(await r.getSessionBlob('s1')).toEqual(Buffer.from([9]));
    await r.deleteSessionBlob('s1');
    expect(await r.getSessionBlob('s1')).toBeNull();
  });

  it('tx rolls back everything on error', async () => {
    const r = await repo();
    await expect(r.tx(async (t) => {
      await t.setSiteStatus('s1', 'ready');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect((await r.getSite('s1'))!.status).toBe('new');
  });
});

describe('migrate-sqlite', () => {
  /** A small SQLite file in the old schema. */
  function oldDb(): { file: string; sessions: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    const file = path.join(dir, 'projects.db');
    const s = new Database(file);
    s.exec(`
      CREATE TABLE sites (id TEXT PRIMARY KEY, name TEXT NOT NULL, entry_url TEXT NOT NULL, hint TEXT, auth TEXT NOT NULL,
        credential_ref TEXT, attachments INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, budget_overrides TEXT,
        status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'skill');
      CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, dedup_hash TEXT NOT NULL UNIQUE, project_name TEXT NOT NULL,
        location TEXT, sector TEXT, expertise TEXT, consultant_type TEXT, engagement_period_months REAL, published_date TEXT,
        deadline TEXT, related_url TEXT NOT NULL, scraped_at TEXT NOT NULL, site_id TEXT NOT NULL, last_seen_at TEXT NOT NULL,
        content_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, actor TEXT, site_id TEXT, run_id TEXT,
        details TEXT, created_at TEXT NOT NULL);
      INSERT INTO sites VALUES ('s1','S1','https://s1.org',NULL,'none',NULL,0,1,NULL,'ready','2026-01-01','2026-01-01','skill');
      INSERT INTO projects (id, dedup_hash, project_name, related_url, scraped_at, site_id, last_seen_at, content_hash, engagement_period_months)
        VALUES (7,'h7','Seven','https://s1.org/7','2026-01-01','s1','2026-01-01','c',2.5), (42,'h42','Forty-two','https://s1.org/42','2026-01-01','s1','2026-01-01','c',NULL);
      INSERT INTO audit_log (event, created_at) VALUES ('run_started','2026-01-01');
    `);
    s.close();
    const sessions = path.join(dir, 'sessions');
    mkdirSync(sessions);
    writeFileSync(path.join(sessions, 's1.bin'), Buffer.from([1, 2, 3]));
    return { file, sessions };
  }

  it('copies rows with their ids, continues the id sequence, copies session blobs', async () => {
    const r = await testRepo();
    await r.seedSite({ id: 'seeded', name: 'Seeded', entryUrl: 'https://x.org', auth: 'none', attachments: false, enabled: true });
    const { file, sessions } = oldDb();
    const rep = await migrateSqlite(r.db!, file, sessions);
    expect(rep.tables.projects).toEqual({ sqlite: 2, postgres: 2 });
    expect(rep.sessions).toBe(1);
    expect((await r.listSites()).map((s) => s.id)).toEqual(['s1']); // boot-seeded rows replaced by the old ones
    expect((await r.query<{ id: number }>('SELECT id FROM projects ORDER BY id')).map((x) => x.id)).toEqual([7, 42]);
    await r.upsertProject(rec({ dedup_hash: 'new' }), { runId: 'r', siteId: 's1' });
    expect((await r.getProjectByHash('new'))!).toMatchObject({ id: 43 });
    expect(await r.getSessionBlob('s1')).toEqual(Buffer.from([1, 2, 3]));
  });

  it('refuses a database that already has data, and changes nothing', async () => {
    const r = await repo();
    await r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    const { file } = oldDb();
    await expect(migrateSqlite(r.db!, file, null)).rejects.toThrow(/already has/);
    expect((await r.queryProjects({ status: 'all' })).total).toBe(1);
    expect((await r.getSite('s1'))!.name).toBe('S1');
  });
});
