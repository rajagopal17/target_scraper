import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type pg from 'pg';
import type { DB } from './db.js';

/** Copy order respects foreign keys (sites and runs before what points at them). */
export const TABLES = [
  'sites', 'runs', 'projects', 'project_sources', 'project_versions', 'extraction_review', 'extraction_log',
  'skill_versions', 'site_runs', 'page_cache', 'attention_items', 'audit_log', 'run_lock',
] as const;
const IDENTITY_TABLES = ['projects', 'project_versions', 'extraction_review', 'extraction_log', 'attention_items', 'audit_log'];
const BATCH = 500;

export interface MigrateReport { tables: Record<string, { sqlite: number; postgres: number }>; sessions: number; }

/**
 * One-time copy of the old SQLite database (and the encrypted session files) into Postgres.
 * Everything runs in one transaction and row counts are checked before COMMIT, so a failure leaves Postgres as it was.
 * The SQLite file is opened read-only and never changed.
 * Postgres must hold no data, except sites seeded from config/sites.yaml at boot; those are replaced by the SQLite rows.
 */
export async function migrateSqlite(db: DB, sqliteFile: string, sessionsDir: string | null,
  log: (m: string) => void = () => undefined): Promise<MigrateReport> {
  if (!existsSync(sqliteFile)) throw new Error(`SQLite file not found: ${sqliteFile}`);
  const src = new Database(sqliteFile, { readonly: true, fileMustExist: true });
  const client = await db.pool.connect();
  try {
    const report: MigrateReport = { tables: {}, sessions: 0 };
    await client.query('BEGIN');
    for (const t of [...TABLES, 'sessions']) {
      if (t === 'sites') continue;
      const n = Number((await client.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
      if (n > 0) throw new Error(`Postgres table ${t} already has ${n} row(s); migrate-sqlite only fills an empty database`);
    }
    // Only boot-seeded site rows can exist at this point (checked above); the SQLite rows replace them.
    await client.query('TRUNCATE sites CASCADE');

    const srcTables = new Set((src.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map((r) => r.name));
    for (const t of TABLES) {
      if (!srcTables.has(t)) { report.tables[t] = { sqlite: 0, postgres: 0 }; continue; }
      const pgCols = await columns(client, t);
      const cols = (src.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name).filter((c) => pgCols.has(c));
      const rows = src.prepare(`SELECT ${cols.join(', ')} FROM ${t}`).raw().all() as unknown[][];
      for (let i = 0; i < rows.length; i += BATCH) {
        const chunk = rows.slice(i, i + BATCH);
        const values: unknown[] = [];
        const tuples = chunk.map((r) => `(${r.map((v) => { values.push(v); return `$${values.length}`; }).join(',')})`);
        await client.query(`INSERT INTO ${t} (${cols.join(', ')}) OVERRIDING SYSTEM VALUE VALUES ${tuples.join(',')}`, values);
      }
      const pgCount = Number((await client.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
      report.tables[t] = { sqlite: rows.length, postgres: pgCount };
      if (pgCount !== rows.length) throw new Error(`${t}: copied ${rows.length} rows but Postgres has ${pgCount}`);
      log(`${t}: ${rows.length}`);
    }
    for (const t of IDENTITY_TABLES) {
      // the next id continues after the copied ones
      await client.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 1), (SELECT MAX(id) FROM ${t}) IS NOT NULL)`);
    }

    if (sessionsDir && existsSync(sessionsDir)) {
      const now = new Date().toISOString();
      for (const f of readdirSync(sessionsDir).filter((x) => x.endsWith('.bin'))) {
        // copied as-is: still encrypted with SESSION_KEY, never decrypted here
        await client.query('INSERT INTO sessions (site_id, data, updated_at) VALUES ($1, $2, $3)',
          [f.slice(0, -4), readFileSync(path.join(sessionsDir, f)), now]);
        report.sessions++;
      }
      log(`sessions: ${report.sessions}`);
    }
    await client.query('COMMIT');
    return report;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
    src.close();
  }
}

async function columns(c: pg.PoolClient, table: string): Promise<Set<string>> {
  const r = await c.query<{ column_name: string }>(
    'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table]);
  return new Set(r.rows.map((x) => x.column_name));
}
