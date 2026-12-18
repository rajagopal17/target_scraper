/**
 * The topics' own tables and migrations (src/topics/migrations, tracked in topic_migrations). Only the topics
 * container applies them; the scraper's migration chain never sees them, so a problem here cannot stop the
 * scraper starting.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DB, Queryable } from '../db/db.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function runTopicMigrations(db: DB, dir = DIR): Promise<string[]> {
  const c = await db.pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(hashtext($1))', [`topic-migrations:${db.schema}`]);
    await c.query('CREATE TABLE IF NOT EXISTS topic_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const applied = new Set((await c.query<{ name: string }>('SELECT name FROM topic_migrations')).rows.map((r) => r.name));
    const ran: string[] = [];
    for (const f of readdirSync(dir).filter((x) => /^\d{3}_.+\.sql$/.test(x)).sort()) {
      if (applied.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(readFileSync(path.join(dir, f), 'utf8'));
        await c.query('INSERT INTO topic_migrations(name, applied_at) VALUES ($1, $2)', [f, new Date().toISOString()]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`topic migration ${f} failed: ${(e as Error).message}`);
      }
      ran.push(f);
    }
    return ran;
  } finally {
    await c.query('SELECT pg_advisory_unlock(hashtext($1))', [`topic-migrations:${db.schema}`]).catch(() => undefined);
    c.release();
  }
}

export interface ActiveCall { id: number; project_name: string; sector: string | null; expertise: string | null }
export interface StoredTopic { id: number; name: string; named_by: 'ai' | 'keywords'; keywords: string[]; centre: number[]; threshold: number }

export class TopicStore {
  constructor(private readonly q: Queryable) {}

  /** Active calls, read-only. The topics never write to the scraper's tables. */
  async activeCalls(): Promise<ActiveCall[]> {
    return (await this.q.query<ActiveCall>(`SELECT id, project_name, sector, expertise FROM projects WHERE status = 'active' ORDER BY id`)).rows;
  }

  async embeddings(model: string): Promise<Map<number, { hash: string; vector: number[] }>> {
    const r = await this.q.query<{ project_id: number; text_hash: string; vector: number[] }>(
      'SELECT project_id, text_hash, vector FROM topic_embeddings WHERE model = $1', [model]);
    return new Map(r.rows.map((x) => [x.project_id, { hash: x.text_hash, vector: x.vector.map(Number) }]));
  }

  async saveEmbeddings(model: string, rows: { id: number; hash: string; vector: number[] }[]): Promise<void> {
    for (const r of rows) {
      await this.q.query(`INSERT INTO topic_embeddings(project_id, model, text_hash, vector) VALUES ($1, $2, $3, $4)
        ON CONFLICT (project_id, model) DO UPDATE SET text_hash = EXCLUDED.text_hash, vector = EXCLUDED.vector`, [r.id, model, r.hash, r.vector]);
    }
  }

  async activeTopics(): Promise<StoredTopic[]> {
    const r = await this.q.query<{ id: number; name: string; named_by: 'ai' | 'keywords'; keywords: string; centre: number[]; threshold: number }>(
      'SELECT id, name, named_by, keywords, centre, threshold FROM topic_topics WHERE active ORDER BY id');
    return r.rows.map((x) => ({ ...x, keywords: JSON.parse(x.keywords) as string[], centre: x.centre.map(Number) }));
  }

  async memberIds(): Promise<Set<number>> {
    const r = await this.q.query<{ project_id: number }>(
      'SELECT m.project_id FROM topic_members m LEFT JOIN topic_topics t ON t.id = m.topic_id WHERE m.topic_id IS NULL OR t.active');
    return new Set(r.rows.map((x) => x.project_id));
  }

  async startRun(id: string, kind: 'refit' | 'assign'): Promise<void> {
    await this.q.query(`INSERT INTO topic_runs(id, kind, started_at, status) VALUES ($1, $2, $3, 'running')`, [id, kind, new Date().toISOString()]);
  }

  async finishRun(id: string, status: 'done' | 'failed', o: { error?: string; stats?: unknown } = {}): Promise<void> {
    await this.q.query('UPDATE topic_runs SET status = $2, finished_at = $3, error = $4, stats = $5 WHERE id = $1',
      [id, status, new Date().toISOString(), o.error ?? null, o.stats === undefined ? null : JSON.stringify(o.stats)]);
  }

  /** A run left "running" by a crash more than 2 hours ago is marked failed, so it never blocks the next one. */
  async failStaleRuns(): Promise<void> {
    const before = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await this.q.query(`UPDATE topic_runs SET status = 'failed', finished_at = $2, error = 'stopped before it finished'
      WHERE status = 'running' AND started_at < $1`, [before, new Date().toISOString()]);
  }
}
