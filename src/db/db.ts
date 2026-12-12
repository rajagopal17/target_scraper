import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// COUNT/SUM come back as int8/numeric; the code expects plain numbers (values stay far below 2^53).
pg.types.setTypeParser(20, (v) => Number(v));   // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

/** Anything that runs a query: the pool, or one client inside a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = Record<string, unknown>>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export interface DB {
  pool: pg.Pool;
  /** Postgres schema all tables live in (tests use a throwaway one per app). */
  schema: string;
  close(): Promise<void>;
}

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Opens a pool on `url`. With a `schema` other than public, the schema is created if needed and every connection's
 * search_path points at it, so the same SQL runs unqualified.
 */
export async function openDb(url: string, o: { schema?: string; max?: number } = {}): Promise<DB> {
  if (!url) throw new Error('DATABASE_URL is not set (postgres://user:password@host:5432/db)');
  const schema = o.schema ?? 'public';
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid schema name: ${schema}`);
  if (schema !== 'public') {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try { await c.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`); } finally { await c.end(); }
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: o.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 60_000,
    options: `-c search_path=${schema}`,
  });
  pool.on('error', () => { /* an idle client dropped (server restart); the pool reconnects on next use */ });
  return { pool, schema, close: () => pool.end() };
}

/** Drops a throwaway schema (tests). Refuses public. */
export async function dropSchema(db: DB): Promise<void> {
  if (db.schema === 'public') throw new Error('refusing to drop schema public');
  await db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`);
}

/** Applies `NNN_*.sql` migrations in order; each runs at most once, in its own transaction, under an advisory lock. */
export async function runMigrations(db: DB, dir = MIGRATIONS_DIR): Promise<string[]> {
  const c = await db.pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(hashtext($1))', [`migrations:${db.schema}`]); // two processes booting at once
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const applied = new Set((await c.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    const ran: string[] = [];
    for (const f of files) {
      if (applied.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(readFileSync(path.join(dir, f), 'utf8'));
        await c.query('INSERT INTO schema_migrations(name, applied_at) VALUES ($1, $2)', [f, new Date().toISOString()]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
      ran.push(f);
    }
    return ran;
  } finally {
    await c.query('SELECT pg_advisory_unlock(hashtext($1))', [`migrations:${db.schema}`]).catch(() => undefined);
    c.release();
  }
}
