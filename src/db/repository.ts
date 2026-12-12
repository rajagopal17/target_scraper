import { Readable } from 'node:stream';
import type { SiteInput, Site, SiteStatus } from '../config/schema.js';
import { EXPECTED_COLUMNS } from '../config/context.js';
import {
  DATA_FIELDS, nowIso, type AttentionKind, type Counts, type ProjectFields, type ProjectRecord,
  type Project12, type ReviewReason, type RunStatus, type SiteRunStatus,
} from '../core/types.js';
import { ConflictError, NotFoundError, RunInProgressError } from '../core/errors.js';
import { contentHash } from '../extract/dedup.js';
import type { DB, Queryable } from './db.js';

export interface ProjectFilter {
  site?: string;
  status?: 'active' | 'expired' | 'all';
  deadline_from?: string;
  deadline_to?: string;
  sector?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface SkillVersionRow {
  site_id: string; version: number; status: 'draft' | 'approved' | 'retired';
  origin: 'discovery' | 'selfheal' | 'manual'; file_path: string; file_sha256: string;
  dry_run_report: string | null; created_at: string; approved_by: string | null;
  approved_at: string | null; notes: string | null;
}

export interface LlmLogEntry {
  runId: string; siteId: string; skillVersion?: number | null; purpose: string;
  provider: string; model: string; inputTokens: number; outputTokens: number;
  cachedTokens: number; costUsd: number; promptHash: string | null; decisions?: unknown;
}

export interface AttentionRow {
  id: number; kind: string; site_id: string | null; ref: string | null; message: string | null;
  created_at: string; resolved_at: string | null;
}

export interface ReviewRow {
  id: number; run_id: string | null; site_id: string | null; url: string | null; reason: string;
  payload: string | null; created_at: string; resolved: number;
}

interface SiteRow {
  id: string; name: string; entry_url: string; hint: string | null; kind: string | null; auth: string;
  credential_ref: string | null; attachments: number; enabled: number; budget_overrides: string | null;
  status: string; created_at: string; updated_at: string;
}

const toSite = (r: SiteRow): Site => ({
  id: r.id, name: r.name, entryUrl: r.entry_url, hint: r.hint ?? undefined, kind: (r.kind ?? 'skill') as Site['kind'],
  auth: r.auth as Site['auth'], credentialRef: r.credential_ref ?? undefined,
  attachments: !!r.attachments, enabled: !!r.enabled,
  budgetOverrides: r.budget_overrides ? JSON.parse(r.budget_overrides) : undefined,
  status: r.status as SiteStatus, createdAt: r.created_at, updatedAt: r.updated_at,
});

const PROJECT12_SQL = EXPECTED_COLUMNS.join(', ');

/** SQL is written with `?` placeholders (as before) and numbered for Postgres here. No query uses a literal `?`. */
const numbered = (sql: string) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };

export class Repository {
  /**
   * @param q the pool, or one client while inside `tx()`
   * @param db the owning database (pool + schema); null only for repositories bound to a transaction client
   */
  constructor(private readonly q: Queryable, public readonly db: DB | null = null, private readonly inTx = false) {}

  static fromDb(db: DB): Repository { return new Repository(db.pool, db); }

  // ---------- query helpers ----------
  private async rows<T>(sql: string, ...args: unknown[]): Promise<T[]> {
    return (await this.q.query(numbered(sql), args)).rows as T[];
  }
  private async one<T>(sql: string, ...args: unknown[]): Promise<T | undefined> {
    return (await this.rows<T>(sql, ...args))[0];
  }
  /** Rows changed. */
  private async run(sql: string, ...args: unknown[]): Promise<number> {
    return (await this.q.query(numbered(sql), args)).rowCount ?? 0;
  }
  /** INSERT … RETURNING id. */
  private async insertId(sql: string, ...args: unknown[]): Promise<number> {
    const r = await this.one<{ id: number }>(`${sql} RETURNING id`, ...args);
    return Number(r!.id);
  }

  /** Raw read for tests and diagnostics (same `?` placeholders). */
  async query<T = Record<string, unknown>>(sql: string, ...args: unknown[]): Promise<T[]> { return this.rows<T>(sql, ...args); }

  async ping(): Promise<void> { await this.q.query('SELECT 1'); }

  /** Transaction-scoped advisory lock on a string key (no-op outside a transaction would release at once). */
  async advisoryLock(key: string): Promise<void> {
    if (!this.inTx) throw new Error('advisoryLock needs a transaction');
    await this.q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
  }

  /** Runs `fn` in one transaction (nested calls join the outer one). */
  async tx<T>(fn: (r: Repository) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    if (!this.db) throw new Error('no pool to start a transaction on');
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(new Repository(client, this.db, true));
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // ---------- sites ----------
  async seedSite(s: SiteInput): Promise<boolean> {
    const n = await this.run(`INSERT INTO sites
      (id,name,entry_url,hint,kind,auth,credential_ref,attachments,enabled,budget_overrides,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?, 'new', ?, ?) ON CONFLICT (id) DO NOTHING`,
      s.id, s.name, s.entryUrl, s.hint ?? null, s.kind ?? 'skill', s.auth, s.credentialRef ?? null, s.attachments ? 1 : 0,
      s.enabled ? 1 : 0, s.budgetOverrides ? JSON.stringify(s.budgetOverrides) : null, nowIso(), nowIso(),
    );
    return n > 0;
  }

  async createSite(s: SiteInput): Promise<Site> {
    if (!(await this.seedSite(s))) throw new ConflictError(`site ${s.id} already exists`);
    return (await this.getSite(s.id))!;
  }

  async updateSite(id: string, patch: Partial<SiteInput>): Promise<Site> {
    const cur = await this.getSite(id);
    if (!cur) throw new NotFoundError(`site ${id}`);
    const next = { ...cur, ...patch, id };
    await this.run(`UPDATE sites SET name=?, entry_url=?, hint=?, kind=?, auth=?, credential_ref=?, attachments=?,
      enabled=?, budget_overrides=?, updated_at=? WHERE id=?`,
      next.name, next.entryUrl, next.hint ?? null, next.kind ?? 'skill', next.auth, next.credentialRef ?? null,
      next.attachments ? 1 : 0, next.enabled ? 1 : 0,
      next.budgetOverrides ? JSON.stringify(next.budgetOverrides) : null, nowIso(), id,
    );
    return (await this.getSite(id))!;
  }

  async getSite(id: string): Promise<Site | null> {
    const r = await this.one<SiteRow>('SELECT * FROM sites WHERE id=?', id);
    return r ? toSite(r) : null;
  }

  async listSites(): Promise<Site[]> {
    return (await this.rows<SiteRow>('SELECT * FROM sites ORDER BY id')).map(toSite);
  }

  async setSiteStatus(id: string, status: SiteStatus): Promise<void> {
    await this.run('UPDATE sites SET status=?, updated_at=? WHERE id=?', status, nowIso(), id);
  }

  // ---------- projects ----------
  async getProjectByHash(hash: string): Promise<(Project12 & { site_id: string; status: string; content_hash: string }) | null> {
    return (await this.one<never>('SELECT * FROM projects WHERE dedup_hash=?', hash)) ?? null;
  }

  async isKnown(siteId: string, dedupHash: string): Promise<boolean> {
    return !!(await this.one('SELECT 1 FROM projects WHERE site_id=? AND dedup_hash=?', siteId, dedupHash));
  }

  /** Transactional upsert by dedup_hash (SPEC F4). The row is locked so two writers cannot both insert or both diff. */
  async upsertProject(rec: ProjectRecord, ctx: { runId: string; siteId: string }): Promise<'new' | 'updated' | 'unchanged'> {
    return this.tx(async (t) => {
      const now = nowIso();
      const ch = contentHash(rec);
      const inserted = await t.one<{ id: number }>(`INSERT INTO projects (dedup_hash, project_name, location, sector, expertise,
        consultant_type, engagement_period_months, published_date, deadline, related_url, scraped_at,
        site_id, last_seen_at, content_hash, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'active')
        ON CONFLICT (dedup_hash) DO NOTHING RETURNING id`,
        rec.dedup_hash, rec.project_name, rec.location, rec.sector, rec.expertise, rec.consultant_type,
        rec.engagement_period_months, rec.published_date, rec.deadline, rec.related_url, now,
        ctx.siteId, now, ch,
      );
      let outcome: 'new' | 'updated' | 'unchanged';
      let projectId: number;
      if (inserted) {
        projectId = inserted.id;
        outcome = 'new';
      } else {
        const existing = (await t.one<ProjectFields & { id: number; content_hash: string; status: string }>(
          'SELECT * FROM projects WHERE dedup_hash=? FOR UPDATE', rec.dedup_hash))!;
        projectId = existing.id;
        if (existing.content_hash !== ch) {
          const diff: Record<string, { old: unknown; new: unknown }> = {};
          for (const k of DATA_FIELDS) {
            if ((existing[k] ?? null) !== (rec[k] ?? null)) diff[k] = { old: existing[k] ?? null, new: rec[k] ?? null };
          }
          await t.run(`UPDATE projects SET project_name=?, location=?, sector=?, expertise=?, consultant_type=?,
            engagement_period_months=?, published_date=?, deadline=?, related_url=?, content_hash=?,
            last_seen_at=?, status='active' WHERE id=?`,
            rec.project_name, rec.location, rec.sector, rec.expertise, rec.consultant_type,
            rec.engagement_period_months, rec.published_date, rec.deadline, rec.related_url, ch, now, projectId,
          );
          await t.run('INSERT INTO project_versions (project_id, run_id, changed_fields, changed_at) VALUES (?,?,?,?)',
            projectId, ctx.runId, JSON.stringify(diff), now);
          outcome = 'updated';
        } else {
          await t.run(`UPDATE projects SET last_seen_at=?, status='active' WHERE id=?`, now, projectId);
          outcome = 'unchanged';
        }
      }
      await t.recordSource(projectId, ctx.runId, rec.related_url, now);
      return outcome;
    });
  }

  /** Unchanged item seen again (cache hit): bump last_seen_at and record the source. */
  async touchProject(dedupHash: string, runId: string, url: string): Promise<boolean> {
    const now = nowIso();
    const p = await this.one<{ id: number }>('UPDATE projects SET last_seen_at=? WHERE dedup_hash=? RETURNING id', now, dedupHash);
    if (!p) return false;
    await this.recordSource(p.id, runId, url, now);
    return true;
  }

  private async recordSource(projectId: number, runId: string, url: string, at: string): Promise<void> {
    await this.run(`INSERT INTO project_sources (project_id, run_id, url, seen_at) VALUES (?,?,?,?)
      ON CONFLICT (project_id, run_id) DO UPDATE SET url=excluded.url, seen_at=excluded.seen_at`, projectId, runId, url, at);
  }

  async expireProject(dedupHash: string): Promise<boolean> {
    return (await this.run(`UPDATE projects SET status='expired' WHERE dedup_hash=? AND status='active'`, dedupHash)) > 0;
  }

  /** status='expired' where deadline < today; never deletes rows. */
  async markExpired(today: string): Promise<number> {
    return this.run(`UPDATE projects SET status='expired' WHERE status='active' AND deadline IS NOT NULL AND deadline < ?`, today);
  }

  private projectWhere(f: ProjectFilter): { sql: string; args: unknown[] } {
    const w: string[] = [];
    const args: unknown[] = [];
    const status = f.status ?? 'active';
    if (status !== 'all') { w.push('status = ?'); args.push(status); }
    if (f.site) { w.push('site_id = ?'); args.push(f.site); }
    if (f.deadline_from) { w.push('deadline >= ?'); args.push(f.deadline_from); }
    if (f.deadline_to) { w.push('deadline <= ?'); args.push(f.deadline_to); }
    if (f.sector) { w.push('lower(sector) = lower(?)'); args.push(f.sector); }
    if (f.q) {
      // ILIKE keeps SQLite's case-insensitive LIKE; % and _ typed by the caller are matched literally.
      w.push(`(project_name ILIKE ? ESCAPE '\\' OR expertise ILIKE ? ESCAPE '\\' OR location ILIKE ? ESCAPE '\\')`);
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like, like);
    }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args };
  }

  /** Up to `cap + 1` matching projects (so callers can tell "more than cap" apart), same filters as queryProjects. */
  async projectsForSelection(f: ProjectFilter, cap: number): Promise<Project12[]> {
    const { sql, args } = this.projectWhere(f);
    return this.rows<Project12>(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id LIMIT ?`,
      ...args, Math.min(cap + 1, 1_000_000));
  }

  async queryProjects(f: ProjectFilter = {}): Promise<{ items: Project12[]; total: number }> {
    const { sql, args } = this.projectWhere(f);
    const total = (await this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM projects ${sql}`, ...args))!.n;
    const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
    const items = await this.rows<Project12>(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id LIMIT ? OFFSET ?`,
      ...args, limit, f.offset ?? 0);
    return { items, total };
  }

  /** CSV with exactly the 12 contract columns, header in contract order. */
  async exportCsv(f: ProjectFilter = {}): Promise<Readable> {
    const { sql, args } = this.projectWhere(f);
    const rows = await this.rows<Record<string, unknown>>(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id`, ...args);
    const esc = (v: unknown): string => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    function* lines(): Generator<string> {
      yield `${EXPECTED_COLUMNS.join(',')}\n`;
      for (const row of rows) yield `${EXPECTED_COLUMNS.map((c) => esc(row[c])).join(',')}\n`;
    }
    return Readable.from(lines());
  }

  // ---------- page cache ----------
  async getPageHash(siteId: string, url: string): Promise<string | null> {
    const r = await this.one<{ content_hash: string }>('SELECT content_hash FROM page_cache WHERE site_id=? AND url=?', siteId, url);
    return r?.content_hash ?? null;
  }

  async setPageHash(siteId: string, url: string, hash: string): Promise<void> {
    await this.run(`INSERT INTO page_cache (site_id, url, content_hash, last_fetched_at) VALUES (?,?,?,?)
      ON CONFLICT (site_id, url) DO UPDATE SET content_hash=excluded.content_hash, last_fetched_at=excluded.last_fetched_at`,
      siteId, url, hash, nowIso());
  }

  // ---------- review ----------
  async addReview(r: { runId: string; siteId: string; url: string | null; reason: ReviewReason; payload: unknown }): Promise<number> {
    return this.insertId('INSERT INTO extraction_review (run_id, site_id, url, reason, payload, created_at) VALUES (?,?,?,?,?,?)',
      r.runId, r.siteId, r.url, r.reason, JSON.stringify(r.payload ?? null), nowIso());
  }

  async listReview(f: { site?: string; resolved?: boolean } = {}): Promise<ReviewRow[]> {
    const w = ['resolved = ?'];
    const args: unknown[] = [f.resolved ? 1 : 0];
    if (f.site) { w.push('site_id = ?'); args.push(f.site); }
    return this.rows<ReviewRow>(`SELECT * FROM extraction_review WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 500`, ...args);
  }

  async getReview(id: number): Promise<ReviewRow | null> {
    return (await this.one<ReviewRow>('SELECT * FROM extraction_review WHERE id=?', id)) ?? null;
  }

  async resolveReview(id: number): Promise<void> {
    await this.run('UPDATE extraction_review SET resolved=1 WHERE id=?', id);
  }

  // ---------- extraction log ----------
  async logLlmCall(e: LlmLogEntry): Promise<number> {
    return this.insertId(`INSERT INTO extraction_log (run_id, site_id, skill_version, purpose, provider, model,
      input_tokens, output_tokens, cached_tokens, cost_usd, prompt_hash, decisions, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      e.runId, e.siteId, e.skillVersion ?? null, e.purpose, e.provider, e.model, e.inputTokens, e.outputTokens,
      e.cachedTokens, e.costUsd, e.promptHash, e.decisions === undefined ? null : JSON.stringify(e.decisions), nowIso());
  }

  async setLogDecisions(id: number, decisions: unknown): Promise<void> {
    await this.run('UPDATE extraction_log SET decisions=? WHERE id=?', JSON.stringify(decisions), id);
  }

  async countLlmCalls(runId: string, siteId?: string): Promise<number> {
    const r = siteId
      ? await this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM extraction_log WHERE run_id=? AND site_id=? AND model != 'prefilter'`, runId, siteId)
      : await this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM extraction_log WHERE run_id=? AND model != 'prefilter'`, runId);
    return r!.n;
  }

  /** Total LLM cost logged since `sinceIso` for calls whose run_id starts with `runPrefix` (e.g. "select:"). */
  async llmSpendSince(sinceIso: string, runPrefix: string): Promise<number> {
    const r = await this.one<{ usd: number }>(`SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM extraction_log
      WHERE created_at >= ? AND starts_with(run_id, ?)`, sinceIso, runPrefix);
    return Number(r!.usd);
  }

  async usage(f: { from?: string; to?: string; site?: string }): Promise<unknown[]> {
    const w: string[] = [`model != 'prefilter'`];
    const args: unknown[] = [];
    if (f.from) { w.push('created_at >= ?'); args.push(f.from); }
    if (f.to) { w.push('created_at <= ?'); args.push(f.to); }
    if (f.site) { w.push('site_id = ?'); args.push(f.site); }
    return this.rows(`SELECT site_id, purpose, provider, model, COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cached_tokens) AS cached_tokens,
      ROUND(SUM(cost_usd)::numeric, 6) AS cost_usd FROM extraction_log WHERE ${w.join(' AND ')}
      GROUP BY site_id, purpose, provider, model ORDER BY site_id, purpose`, ...args);
  }

  // ---------- skills ----------
  async nextSkillVersion(siteId: string): Promise<number> {
    const r = await this.one<{ v: number | null }>('SELECT MAX(version) AS v FROM skill_versions WHERE site_id=?', siteId);
    return (r?.v ?? 0) + 1;
  }

  async insertSkillVersion(r: Omit<SkillVersionRow, 'approved_by' | 'approved_at' | 'created_at'>): Promise<void> {
    await this.run(`INSERT INTO skill_versions (site_id, version, status, origin, file_path, file_sha256, dry_run_report,
      created_at, notes) VALUES (?,?,?,?,?,?,?,?,?)`,
      r.site_id, r.version, r.status, r.origin, r.file_path, r.file_sha256, r.dry_run_report, nowIso(), r.notes,
    );
  }

  async getSkillVersion(siteId: string, version: number): Promise<SkillVersionRow | null> {
    return (await this.one<SkillVersionRow>('SELECT * FROM skill_versions WHERE site_id=? AND version=?', siteId, version)) ?? null;
  }

  async latestSkillByStatus(siteId: string, status: SkillVersionRow['status']): Promise<SkillVersionRow | null> {
    return (await this.one<SkillVersionRow>('SELECT * FROM skill_versions WHERE site_id=? AND status=? ORDER BY version DESC LIMIT 1',
      siteId, status)) ?? null;
  }

  async listSkillVersions(siteId: string): Promise<SkillVersionRow[]> {
    return this.rows<SkillVersionRow>('SELECT * FROM skill_versions WHERE site_id=? ORDER BY version DESC', siteId);
  }

  async setSkillStatus(siteId: string, version: number, status: SkillVersionRow['status'], by?: string, notes?: string): Promise<void> {
    if (status === 'approved') {
      await this.run('UPDATE skill_versions SET status=?, approved_by=?, approved_at=?, notes=COALESCE(?, notes) WHERE site_id=? AND version=?',
        status, by ?? null, nowIso(), notes ?? null, siteId, version);
    } else {
      await this.run('UPDATE skill_versions SET status=?, notes=COALESCE(?, notes) WHERE site_id=? AND version=?',
        status, notes ?? null, siteId, version);
    }
  }

  // ---------- runs ----------
  /** Acquire the single-run lock; a stale lock (older than staleMs) is taken over. Safe across processes. */
  async acquireLock(runId: string, staleMs: number): Promise<{ tookOver: string | null }> {
    return this.tx(async (t) => {
      const fresh = await t.one('INSERT INTO run_lock (id, run_id, acquired_at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id', runId, nowIso());
      if (fresh) return { tookOver: null };
      const cur = (await t.one<{ run_id: string; acquired_at: string }>('SELECT run_id, acquired_at FROM run_lock WHERE id=1 FOR UPDATE'))!;
      const age = Date.now() - Date.parse(cur.acquired_at);
      if (age < staleMs) throw new RunInProgressError(cur.run_id);
      await t.run('UPDATE run_lock SET run_id=?, acquired_at=? WHERE id=1', runId, nowIso());
      return { tookOver: cur.run_id };
    });
  }

  async releaseLock(runId: string): Promise<void> {
    await this.run('DELETE FROM run_lock WHERE id=1 AND run_id=?', runId);
  }

  async currentLock(): Promise<{ run_id: string; acquired_at: string } | null> {
    return (await this.one<never>('SELECT run_id, acquired_at FROM run_lock WHERE id=1')) ?? null;
  }

  async createRun(r: { id: string; trigger: string; dryRun: boolean; contextHash: string }): Promise<void> {
    await this.run(`INSERT INTO runs (id, trigger, dry_run, context_hash, started_at, status) VALUES (?,?,?,?,?, 'running')`,
      r.id, r.trigger, r.dryRun ? 1 : 0, r.contextHash, nowIso());
  }

  async finishRun(id: string, status: RunStatus, summary: unknown): Promise<void> {
    await this.run('UPDATE runs SET status=?, finished_at=?, summary=? WHERE id=?', status, nowIso(), JSON.stringify(summary), id);
  }

  /** finished_at (UTC ISO) of the site's latest successful, non-dry run, or null. */
  async lastOkSiteRun(siteId: string): Promise<string | null> {
    const r = await this.one<{ finished_at: string }>(`SELECT sr.finished_at FROM site_runs sr JOIN runs r ON r.id = sr.run_id
      WHERE sr.site_id = ? AND r.dry_run = 0 AND sr.status IN ('ok','unapproved_recipe') AND sr.finished_at IS NOT NULL
      ORDER BY sr.finished_at DESC LIMIT 1`, siteId);
    return r?.finished_at ?? null;
  }

  async getRun(id: string): Promise<Record<string, unknown> | null> {
    const run = await this.one<Record<string, unknown>>('SELECT * FROM runs WHERE id=?', id);
    if (!run) return null;
    const siteRuns = (await this.rows<Record<string, unknown>>('SELECT * FROM site_runs WHERE run_id=? ORDER BY started_at', id))
      .map((s) => ({ ...s, counts: s.counts ? JSON.parse(String(s.counts)) : null }));
    return { ...run, dry_run: !!run.dry_run, summary: run.summary ? JSON.parse(String(run.summary)) : null, site_runs: siteRuns };
  }

  async listRuns(limit = 20): Promise<Record<string, unknown>[]> {
    return (await this.rows<Record<string, unknown>>('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?', Math.min(Math.max(limit, 1), 200)))
      .map((r) => ({ ...r, dry_run: !!r.dry_run, summary: r.summary ? JSON.parse(String(r.summary)) : null }));
  }

  async upsertSiteRun(r: {
    runId: string; siteId: string; skillVersion?: number | null; status: SiteRunStatus; counts?: Counts | null;
    tokens?: number; costUsd?: number; error?: string | null; startedAt: string; finishedAt?: string | null;
  }): Promise<void> {
    await this.run(`INSERT INTO site_runs (run_id, site_id, skill_version, status, counts, tokens, cost_usd, error, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (run_id, site_id) DO UPDATE SET skill_version=excluded.skill_version,
      status=excluded.status, counts=excluded.counts, tokens=excluded.tokens, cost_usd=excluded.cost_usd,
      error=excluded.error, finished_at=excluded.finished_at`,
      r.runId, r.siteId, r.skillVersion ?? null, r.status, r.counts ? JSON.stringify(r.counts) : null,
      r.tokens ?? 0, r.costUsd ?? 0, r.error ?? null, r.startedAt, r.finishedAt ?? null,
    );
  }

  /** Items seen on the previous finished site run (for zero-item drift detection). */
  async previousSeen(siteId: string, excludeRunId: string): Promise<number | null> {
    const r = await this.one<{ counts: string }>(`SELECT counts FROM site_runs WHERE site_id=? AND run_id != ? AND status IN ('ok','unapproved_recipe')
      AND counts IS NOT NULL ORDER BY finished_at DESC NULLS LAST LIMIT 1`, siteId, excludeRunId);
    return r ? (JSON.parse(r.counts) as Counts).seen : null;
  }

  async runTokenTotals(runId: string, siteId: string): Promise<{ tokens: number; cost: number }> {
    const r = await this.one<{ tokens: number; cost: number }>(`SELECT COALESCE(SUM(input_tokens + output_tokens),0) AS tokens, COALESCE(SUM(cost_usd),0) AS cost
      FROM extraction_log WHERE run_id=? AND site_id=?`, runId, siteId);
    return { tokens: Number(r!.tokens), cost: Number(r!.cost) };
  }

  // ---------- attention ----------
  /** Dedup on unresolved (kind, site_id, ref): update message/created_at instead of duplicating. */
  async upsertAttention(kind: AttentionKind, siteId: string | null, ref: string | null, message: string): Promise<number> {
    const existing = await this.one<{ id: number }>(`SELECT id FROM attention_items WHERE kind=? AND site_id IS NOT DISTINCT FROM ?
      AND ref IS NOT DISTINCT FROM ? AND resolved_at IS NULL`, kind, siteId, ref);
    if (existing) {
      await this.run('UPDATE attention_items SET message=?, created_at=? WHERE id=?', message, nowIso(), existing.id);
      return existing.id;
    }
    return this.insertId('INSERT INTO attention_items (kind, site_id, ref, message, created_at) VALUES (?,?,?,?,?)',
      kind, siteId, ref, message, nowIso());
  }

  async listAttention(resolved = false): Promise<AttentionRow[]> {
    return this.rows<AttentionRow>(`SELECT * FROM attention_items WHERE resolved_at IS ${resolved ? 'NOT ' : ''}NULL ORDER BY created_at DESC, id DESC`);
  }

  async getAttention(id: number): Promise<AttentionRow | null> {
    return (await this.one<AttentionRow>('SELECT * FROM attention_items WHERE id=?', id)) ?? null;
  }

  async resolveAttention(id: number): Promise<void> {
    await this.run('UPDATE attention_items SET resolved_at=? WHERE id=? AND resolved_at IS NULL', nowIso(), id);
  }

  async autoResolveAttention(siteId: string, kinds: AttentionKind[], ref?: string): Promise<number> {
    const placeholders = kinds.map(() => '?').join(',');
    const refSql = ref === undefined ? '' : ' AND ref IS NOT DISTINCT FROM ?';
    const args: unknown[] = [nowIso(), siteId, ...kinds];
    if (ref !== undefined) args.push(ref);
    return this.run(`UPDATE attention_items SET resolved_at=? WHERE site_id=? AND kind IN (${placeholders})${refSql} AND resolved_at IS NULL`, ...args);
  }

  // ---------- sessions (encrypted blobs; see security/session-store.ts) ----------
  async getSessionBlob(siteId: string): Promise<Buffer | null> {
    return (await this.one<{ data: Buffer }>('SELECT data FROM sessions WHERE site_id=?', siteId))?.data ?? null;
  }

  async putSessionBlob(siteId: string, data: Buffer): Promise<void> {
    await this.run(`INSERT INTO sessions (site_id, data, updated_at) VALUES (?,?,?)
      ON CONFLICT (site_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`, siteId, data, nowIso());
  }

  async deleteSessionBlob(siteId: string): Promise<void> {
    await this.run('DELETE FROM sessions WHERE site_id=?', siteId);
  }

  // ---------- audit ----------
  async insertAudit(e: { event: string; actor?: string | null; siteId?: string | null; runId?: string | null; details?: unknown }): Promise<void> {
    await this.run('INSERT INTO audit_log (event, actor, site_id, run_id, details, created_at) VALUES (?,?,?,?,?,?)',
      e.event, e.actor ?? null, e.siteId ?? null, e.runId ?? null, e.details === undefined ? null : JSON.stringify(e.details), nowIso());
  }

  async listAudit(limit = 100): Promise<Record<string, unknown>[]> {
    return this.rows('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit);
  }
}
