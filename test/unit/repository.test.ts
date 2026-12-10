import { describe, expect, it } from 'vitest';
import { EXPECTED_COLUMNS } from '../../src/config/context.js';
import { openDb, runMigrations } from '../../src/db/db.js';
import { Repository } from '../../src/db/repository.js';
import { dedupHash } from '../../src/extract/dedup.js';
import { RunInProgressError } from '../../src/core/errors.js';
import type { ProjectRecord } from '../../src/core/types.js';

function repo() {
  const db = openDb(':memory:');
  runMigrations(db);
  const r = new Repository(db);
  r.seedSite({ id: 's1', name: 'S1', entryUrl: 'https://s1.org', auth: 'none', attachments: false, enabled: true });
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

describe('repository (F4)', () => {
  it('migrations are idempotent', () => {
    const db = openDb(':memory:');
    expect(runMigrations(db)).toEqual(['001_init.sql', '002_site_kind.sql']);
    expect(runMigrations(db)).toEqual([]);
  });

  it('upsert: new → unchanged → updated with a version diff', () => {
    const r = repo();
    expect(r.upsertProject(rec(), { runId: 'r1', siteId: 's1' })).toBe('new');
    expect(r.upsertProject(rec(), { runId: 'r2', siteId: 's1' })).toBe('unchanged');
    expect(r.upsertProject(rec({ deadline: '2027-02-15' }), { runId: 'r3', siteId: 's1' })).toBe('updated');
    const v = r.db.prepare('SELECT changed_fields FROM project_versions').all() as { changed_fields: string }[];
    expect(JSON.parse(v[0].changed_fields)).toEqual({ deadline: { old: '2027-01-15', new: '2027-02-15' } });
    expect((r.db.prepare('SELECT COUNT(*) n FROM project_sources').get() as { n: number }).n).toBe(3);
  });

  it('upsert is transactional (a failure leaves nothing behind)', () => {
    const r = repo();
    expect(() => r.upsertProject(rec(), { runId: 'r1', siteId: 'missing_site' })).toThrow();
    expect(r.queryProjects({ status: 'all' }).total).toBe(0);
  });

  it('markExpired sets status and never deletes rows', () => {
    const r = repo();
    r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    r.upsertProject(rec({ project_name: 'Old one here', related_url: 'https://s1.org/p/2', deadline: '2026-01-01', dedup_hash: 'h2' }), { runId: 'r1', siteId: 's1' });
    expect(r.markExpired('2026-12-01')).toBe(1);
    expect(r.queryProjects().total).toBe(1);
    expect(r.queryProjects({ status: 'all' }).total).toBe(2);
  });

  it('exportCsv header equals the context columns exactly and escapes values', async () => {
    const r = repo();
    r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    let csv = '';
    for await (const chunk of r.exportCsv()) csv += chunk;
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(EXPECTED_COLUMNS.join(','));
    expect(lines[1]).toContain('"Gender assessment, ""phase 2"""');
    expect(lines[1]).toContain('"gender, M&E"');
  });

  it('queryProjects returns only the 12 contract fields', () => {
    const r = repo();
    r.upsertProject(rec(), { runId: 'r1', siteId: 's1' });
    expect(Object.keys(r.queryProjects().items[0])).toEqual([...EXPECTED_COLUMNS]);
  });

  it('run lock: second acquire fails, stale lock is taken over', () => {
    const r = repo();
    r.acquireLock('a', 60_000);
    expect(() => r.acquireLock('b', 60_000)).toThrow(RunInProgressError);
    expect(r.acquireLock('c', -1).tookOver).toBe('a');
    r.releaseLock('c');
    expect(r.currentLock()).toBeNull();
  });

  it('attention items dedup on unresolved (kind, site, ref)', () => {
    const r = repo();
    const a = r.upsertAttention('drift_stopped', 's1', null, 'one');
    const b = r.upsertAttention('drift_stopped', 's1', null, 'two');
    expect(a).toBe(b);
    expect(r.listAttention()).toHaveLength(1);
    expect(r.listAttention()[0].message).toBe('two');
    r.resolveAttention(a);
    expect(r.upsertAttention('drift_stopped', 's1', null, 'three')).not.toBe(a);
  });
});
