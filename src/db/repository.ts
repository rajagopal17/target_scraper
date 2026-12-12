import { Readable } from 'node:stream';
import type { SiteInput, Site, SiteStatus } from '../config/schema.js';
import { EXPECTED_COLUMNS } from '../config/context.js';
import {
  DATA_FIELDS, nowIso, type AttentionKind, type Counts, type ProjectFields, type ProjectRecord,
  type Project12, type ReviewReason, type RunStatus, type SiteRunStatus,
} from '../core/types.js';
import { ConflictError, NotFoundError, RunInProgressError } from '../core/errors.js';
import { contentHash } from '../extract/dedup.js';
import type { DB } from './db.js';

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

export class Repository {
  constructor(public readonly db: DB) {}

  // ---------- sites ----------
  seedSite(s: SiteInput): boolean {
    const r = this.db.prepare(`INSERT OR IGNORE INTO sites
      (id,name,entry_url,hint,kind,auth,credential_ref,attachments,enabled,budget_overrides,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?, 'new', ?, ?)`).run(
      s.id, s.name, s.entryUrl, s.hint ?? null, s.kind ?? 'skill', s.auth, s.credentialRef ?? null, s.attachments ? 1 : 0,
      s.enabled ? 1 : 0, s.budgetOverrides ? JSON.stringify(s.budgetOverrides) : null, nowIso(), nowIso(),
    );
    return r.changes > 0;
  }

  createSite(s: SiteInput): Site {
    if (this.getSite(s.id)) throw new ConflictError(`site ${s.id} already exists`);
    this.seedSite(s);
    return this.getSite(s.id)!;
  }

  updateSite(id: string, patch: Partial<SiteInput>): Site {
    const cur = this.getSite(id);
    if (!cur) throw new NotFoundError(`site ${id}`);
    const next = { ...cur, ...patch, id };
    this.db.prepare(`UPDATE sites SET name=?, entry_url=?, hint=?, kind=?, auth=?, credential_ref=?, attachments=?,
      enabled=?, budget_overrides=?, updated_at=? WHERE id=?`).run(
      next.name, next.entryUrl, next.hint ?? null, next.kind ?? 'skill', next.auth, next.credentialRef ?? null,
      next.attachments ? 1 : 0, next.enabled ? 1 : 0,
      next.budgetOverrides ? JSON.stringify(next.budgetOverrides) : null, nowIso(), id,
    );
    return this.getSite(id)!;
  }

  getSite(id: string): Site | null {
    const r = this.db.prepare('SELECT * FROM sites WHERE id=?').get(id) as SiteRow | undefined;
    return r ? toSite(r) : null;
  }

  listSites(): Site[] {
    return (this.db.prepare('SELECT * FROM sites ORDER BY id').all() as SiteRow[]).map(toSite);
  }

  setSiteStatus(id: string, status: SiteStatus): void {
    this.db.prepare('UPDATE sites SET status=?, updated_at=? WHERE id=?').run(status, nowIso(), id);
  }

  // ---------- projects ----------
  getProjectByHash(hash: string): (Project12 & { site_id: string; status: string; content_hash: string }) | null {
    return (this.db.prepare('SELECT * FROM projects WHERE dedup_hash=?').get(hash) as never) ?? null;
  }

  isKnown(siteId: string, dedupHash: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM projects WHERE site_id=? AND dedup_hash=?').get(siteId, dedupHash);
  }

  /** Transactional upsert by dedup_hash (SPEC F4). */
  upsertProject(rec: ProjectRecord, ctx: { runId: string; siteId: string }): 'new' | 'updated' | 'unchanged' {
    return this.db.transaction((): 'new' | 'updated' | 'unchanged' => {
      const now = nowIso();
      const ch = contentHash(rec);
      const existing = this.db.prepare('SELECT * FROM projects WHERE dedup_hash=?').get(rec.dedup_hash) as
        (ProjectFields & { id: number; content_hash: string; status: string }) | undefined;
      let outcome: 'new' | 'updated' | 'unchanged';
      let projectId: number;
      if (!existing) {
        const r = this.db.prepare(`INSERT INTO projects (dedup_hash, project_name, location, sector, expertise,
          consultant_type, engagement_period_months, published_date, deadline, related_url, scraped_at,
          site_id, last_seen_at, content_hash, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'active')`).run(
          rec.dedup_hash, rec.project_name, rec.location, rec.sector, rec.expertise, rec.consultant_type,
          rec.engagement_period_months, rec.published_date, rec.deadline, rec.related_url, now,
          ctx.siteId, now, ch,
        );
        projectId = Number(r.lastInsertRowid);
        outcome = 'new';
      } else {
        projectId = existing.id;
        if (existing.content_hash !== ch) {
          const diff: Record<string, { old: unknown; new: unknown }> = {};
          for (const k of DATA_FIELDS) {
            if ((existing[k] ?? null) !== (rec[k] ?? null)) diff[k] = { old: existing[k] ?? null, new: rec[k] ?? null };
          }
          this.db.prepare(`UPDATE projects SET project_name=?, location=?, sector=?, expertise=?, consultant_type=?,
            engagement_period_months=?, published_date=?, deadline=?, related_url=?, content_hash=?,
            last_seen_at=?, status='active' WHERE id=?`).run(
            rec.project_name, rec.location, rec.sector, rec.expertise, rec.consultant_type,
            rec.engagement_period_months, rec.published_date, rec.deadline, rec.related_url, ch, now, projectId,
          );
          this.db.prepare('INSERT INTO project_versions (project_id, run_id, changed_fields, changed_at) VALUES (?,?,?,?)')
            .run(projectId, ctx.runId, JSON.stringify(diff), now);
          outcome = 'updated';
        } else {
          this.db.prepare(`UPDATE projects SET last_seen_at=?, status='active' WHERE id=?`).run(now, projectId);
          outcome = 'unchanged';
        }
      }
      this.recordSource(projectId, ctx.runId, rec.related_url, now);
      return outcome;
    })();
  }

  /** Unchanged item seen again (cache hit): bump last_seen_at and record the source. */
  touchProject(dedupHash: string, runId: string, url: string): boolean {
    const p = this.db.prepare('SELECT id FROM projects WHERE dedup_hash=?').get(dedupHash) as { id: number } | undefined;
    if (!p) return false;
    const now = nowIso();
    this.db.prepare('UPDATE projects SET last_seen_at=? WHERE id=?').run(now, p.id);
    this.recordSource(p.id, runId, url, now);
    return true;
  }

  private recordSource(projectId: number, runId: string, url: string, at: string): void {
    this.db.prepare('INSERT OR REPLACE INTO project_sources (project_id, run_id, url, seen_at) VALUES (?,?,?,?)')
      .run(projectId, runId, url, at);
  }

  expireProject(dedupHash: string): boolean {
    return this.db.prepare(`UPDATE projects SET status='expired' WHERE dedup_hash=? AND status='active'`).run(dedupHash).changes > 0;
  }

  /** status='expired' where deadline < today; never deletes rows. */
  markExpired(today: string): number {
    return this.db.prepare(`UPDATE projects SET status='expired' WHERE status='active' AND deadline IS NOT NULL AND deadline < ?`)
      .run(today).changes;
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
      w.push('(project_name LIKE ? OR expertise LIKE ? OR location LIKE ?)');
      const like = `%${f.q}%`;
      args.push(like, like, like);
    }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args };
  }

  /** Up to `cap + 1` matching projects (so callers can tell "more than cap" apart), same filters as queryProjects. */
  projectsForSelection(f: ProjectFilter, cap: number): Project12[] {
    const { sql, args } = this.projectWhere(f);
    return this.db.prepare(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id LIMIT ?`)
      .all(...args, cap + 1) as Project12[];
  }

  queryProjects(f: ProjectFilter = {}): { items: Project12[]; total: number } {
    const { sql, args } = this.projectWhere(f);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM projects ${sql}`).get(...args) as { n: number }).n;
    const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
    const items = this.db.prepare(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id LIMIT ? OFFSET ?`)
      .all(...args, limit, f.offset ?? 0) as Project12[];
    return { items, total };
  }

  /** CSV with exactly the 12 contract columns, header in contract order. */
  exportCsv(f: ProjectFilter = {}): Readable {
    const { sql, args } = this.projectWhere(f);
    const stmt = this.db.prepare(`SELECT ${PROJECT12_SQL} FROM projects ${sql} ORDER BY deadline IS NULL, deadline, id`);
    const esc = (v: unknown): string => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    function* lines(): Generator<string> {
      yield `${EXPECTED_COLUMNS.join(',')}\n`;
      for (const row of stmt.iterate(...args) as Iterable<Record<string, unknown>>) {
        yield `${EXPECTED_COLUMNS.map((c) => esc(row[c])).join(',')}\n`;
      }
    }
    return Readable.from(lines());
  }

  // ---------- page cache ----------
  getPageHash(siteId: string, url: string): string | null {
    const r = this.db.prepare('SELECT content_hash FROM page_cache WHERE site_id=? AND url=?').get(siteId, url) as { content_hash: string } | undefined;
    return r?.content_hash ?? null;
  }

  setPageHash(siteId: string, url: string, hash: string): void {
    this.db.prepare(`INSERT INTO page_cache (site_id, url, content_hash, last_fetched_at) VALUES (?,?,?,?)
      ON CONFLICT(site_id, url) DO UPDATE SET content_hash=excluded.content_hash, last_fetched_at=excluded.last_fetched_at`)
      .run(siteId, url, hash, nowIso());
  }

  // ---------- review ----------
  addReview(r: { runId: string; siteId: string; url: string | null; reason: ReviewReason; payload: unknown }): number {
    return Number(this.db.prepare('INSERT INTO extraction_review (run_id, site_id, url, reason, payload, created_at) VALUES (?,?,?,?,?,?)')
      .run(r.runId, r.siteId, r.url, r.reason, JSON.stringify(r.payload ?? null), nowIso()).lastInsertRowid);
  }

  listReview(f: { site?: string; resolved?: boolean } = {}): ReviewRow[] {
    const w = ['resolved = ?'];
    const args: unknown[] = [f.resolved ? 1 : 0];
    if (f.site) { w.push('site_id = ?'); args.push(f.site); }
    return this.db.prepare(`SELECT * FROM extraction_review WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 500`).all(...args) as ReviewRow[];
  }

  getReview(id: number): ReviewRow | null {
    return (this.db.prepare('SELECT * FROM extraction_review WHERE id=?').get(id) as ReviewRow | undefined) ?? null;
  }

  resolveReview(id: number): void {
    this.db.prepare('UPDATE extraction_review SET resolved=1 WHERE id=?').run(id);
  }

  // ---------- extraction log ----------
  logLlmCall(e: LlmLogEntry): number {
    return Number(this.db.prepare(`INSERT INTO extraction_log (run_id, site_id, skill_version, purpose, provider, model,
      input_tokens, output_tokens, cached_tokens, cost_usd, prompt_hash, decisions, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(e.runId, e.siteId, e.skillVersion ?? null, e.purpose, e.provider, e.model, e.inputTokens, e.outputTokens,
        e.cachedTokens, e.costUsd, e.promptHash, e.decisions === undefined ? null : JSON.stringify(e.decisions), nowIso()).lastInsertRowid);
  }

  setLogDecisions(id: number, decisions: unknown): void {
    this.db.prepare('UPDATE extraction_log SET decisions=? WHERE id=?').run(JSON.stringify(decisions), id);
  }

  countLlmCalls(runId: string, siteId?: string): number {
    const q = siteId
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM extraction_log WHERE run_id=? AND site_id=? AND model != 'prefilter'`).get(runId, siteId)
      : this.db.prepare(`SELECT COUNT(*) AS n FROM extraction_log WHERE run_id=? AND model != 'prefilter'`).get(runId);
    return (q as { n: number }).n;
  }

  /** Total LLM cost logged since `sinceIso` for calls whose run_id starts with `runPrefix` (e.g. "select:"). */
  llmSpendSince(sinceIso: string, runPrefix: string): number {
    const r = this.db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM extraction_log WHERE created_at >= ? AND run_id LIKE ? || '%'`)
      .get(sinceIso, runPrefix) as { usd: number };
    return r.usd;
  }

  usage(f: { from?: string; to?: string; site?: string }): unknown[] {
    const w: string[] = [`model != 'prefilter'`];
    const args: unknown[] = [];
    if (f.from) { w.push('created_at >= ?'); args.push(f.from); }
    if (f.to) { w.push('created_at <= ?'); args.push(f.to); }
    if (f.site) { w.push('site_id = ?'); args.push(f.site); }
    return this.db.prepare(`SELECT site_id, purpose, provider, model, COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cached_tokens) AS cached_tokens,
      ROUND(SUM(cost_usd), 6) AS cost_usd FROM extraction_log WHERE ${w.join(' AND ')}
      GROUP BY site_id, purpose, provider, model ORDER BY site_id, purpose`).all(...args);
  }

  // ---------- skills ----------
  nextSkillVersion(siteId: string): number {
    const r = this.db.prepare('SELECT MAX(version) AS v FROM skill_versions WHERE site_id=?').get(siteId) as { v: number | null };
    return (r.v ?? 0) + 1;
  }

  insertSkillVersion(r: Omit<SkillVersionRow, 'approved_by' | 'approved_at' | 'created_at'>): void {
    this.db.prepare(`INSERT INTO skill_versions (site_id, version, status, origin, file_path, file_sha256, dry_run_report,
      created_at, notes) VALUES (?,?,?,?,?,?,?,?,?)`).run(
      r.site_id, r.version, r.status, r.origin, r.file_path, r.file_sha256, r.dry_run_report, nowIso(), r.notes,
    );
  }

  getSkillVersion(siteId: string, version: number): SkillVersionRow | null {
    return (this.db.prepare('SELECT * FROM skill_versions WHERE site_id=? AND version=?').get(siteId, version) as SkillVersionRow | undefined) ?? null;
  }

  latestSkillByStatus(siteId: string, status: SkillVersionRow['status']): SkillVersionRow | null {
    return (this.db.prepare('SELECT * FROM skill_versions WHERE site_id=? AND status=? ORDER BY version DESC LIMIT 1')
      .get(siteId, status) as SkillVersionRow | undefined) ?? null;
  }

  listSkillVersions(siteId: string): SkillVersionRow[] {
    return this.db.prepare('SELECT * FROM skill_versions WHERE site_id=? ORDER BY version DESC').all(siteId) as SkillVersionRow[];
  }

  setSkillStatus(siteId: string, version: number, status: SkillVersionRow['status'], by?: string, notes?: string): void {
    if (status === 'approved') {
      this.db.prepare('UPDATE skill_versions SET status=?, approved_by=?, approved_at=?, notes=COALESCE(?, notes) WHERE site_id=? AND version=?')
        .run(status, by ?? null, nowIso(), notes ?? null, siteId, version);
    } else {
      this.db.prepare('UPDATE skill_versions SET status=?, notes=COALESCE(?, notes) WHERE site_id=? AND version=?')
        .run(status, notes ?? null, siteId, version);
    }
  }

  // ---------- runs ----------
  /** Acquire the single-run lock; a stale lock (older than staleMs) is taken over. */
  acquireLock(runId: string, staleMs: number): { tookOver: string | null } {
    return this.db.transaction(() => {
      const cur = this.db.prepare('SELECT run_id, acquired_at FROM run_lock WHERE id=1').get() as { run_id: string; acquired_at: string } | undefined;
      if (cur) {
        const age = Date.now() - Date.parse(cur.acquired_at);
        if (age < staleMs) throw new RunInProgressError(cur.run_id);
        this.db.prepare('UPDATE run_lock SET run_id=?, acquired_at=? WHERE id=1').run(runId, nowIso());
        return { tookOver: cur.run_id };
      }
      this.db.prepare('INSERT INTO run_lock (id, run_id, acquired_at) VALUES (1, ?, ?)').run(runId, nowIso());
      return { tookOver: null };
    })();
  }

  releaseLock(runId: string): void {
    this.db.prepare('DELETE FROM run_lock WHERE id=1 AND run_id=?').run(runId);
  }

  currentLock(): { run_id: string; acquired_at: string } | null {
    return (this.db.prepare('SELECT run_id, acquired_at FROM run_lock WHERE id=1').get() as never) ?? null;
  }

  createRun(r: { id: string; trigger: string; dryRun: boolean; contextHash: string }): void {
    this.db.prepare(`INSERT INTO runs (id, trigger, dry_run, context_hash, started_at, status) VALUES (?,?,?,?,?, 'running')`)
      .run(r.id, r.trigger, r.dryRun ? 1 : 0, r.contextHash, nowIso());
  }

  finishRun(id: string, status: RunStatus, summary: unknown): void {
    this.db.prepare('UPDATE runs SET status=?, finished_at=?, summary=? WHERE id=?').run(status, nowIso(), JSON.stringify(summary), id);
  }

  /** finished_at (UTC ISO) of the site's latest successful, non-dry run, or null. */
  lastOkSiteRun(siteId: string): string | null {
    const r = this.db.prepare(`SELECT sr.finished_at FROM site_runs sr JOIN runs r ON r.id = sr.run_id
      WHERE sr.site_id = ? AND r.dry_run = 0 AND sr.status IN ('ok','unapproved_recipe') AND sr.finished_at IS NOT NULL
      ORDER BY sr.finished_at DESC LIMIT 1`).get(siteId) as { finished_at: string } | undefined;
    return r?.finished_at ?? null;
  }

  getRun(id: string): Record<string, unknown> | null {
    const run = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!run) return null;
    const siteRuns = (this.db.prepare('SELECT * FROM site_runs WHERE run_id=? ORDER BY started_at').all(id) as Record<string, unknown>[])
      .map((s) => ({ ...s, counts: s.counts ? JSON.parse(String(s.counts)) : null }));
    return { ...run, dry_run: !!run.dry_run, summary: run.summary ? JSON.parse(String(run.summary)) : null, site_runs: siteRuns };
  }

  listRuns(limit = 20): Record<string, unknown>[] {
    return (this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 200)) as Record<string, unknown>[])
      .map((r) => ({ ...r, dry_run: !!r.dry_run, summary: r.summary ? JSON.parse(String(r.summary)) : null }));
  }

  upsertSiteRun(r: {
    runId: string; siteId: string; skillVersion?: number | null; status: SiteRunStatus; counts?: Counts | null;
    tokens?: number; costUsd?: number; error?: string | null; startedAt: string; finishedAt?: string | null;
  }): void {
    this.db.prepare(`INSERT INTO site_runs (run_id, site_id, skill_version, status, counts, tokens, cost_usd, error, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id, site_id) DO UPDATE SET skill_version=excluded.skill_version,
      status=excluded.status, counts=excluded.counts, tokens=excluded.tokens, cost_usd=excluded.cost_usd,
      error=excluded.error, finished_at=excluded.finished_at`).run(
      r.runId, r.siteId, r.skillVersion ?? null, r.status, r.counts ? JSON.stringify(r.counts) : null,
      r.tokens ?? 0, r.costUsd ?? 0, r.error ?? null, r.startedAt, r.finishedAt ?? null,
    );
  }

  /** Items seen on the previous finished site run (for zero-item drift detection). */
  previousSeen(siteId: string, excludeRunId: string): number | null {
    const r = this.db.prepare(`SELECT counts FROM site_runs WHERE site_id=? AND run_id != ? AND status IN ('ok','unapproved_recipe')
      AND counts IS NOT NULL ORDER BY finished_at DESC LIMIT 1`).get(siteId, excludeRunId) as { counts: string } | undefined;
    return r ? (JSON.parse(r.counts) as Counts).seen : null;
  }

  runTokenTotals(runId: string, siteId: string): { tokens: number; cost: number } {
    const r = this.db.prepare(`SELECT COALESCE(SUM(input_tokens + output_tokens),0) AS tokens, COALESCE(SUM(cost_usd),0) AS cost
      FROM extraction_log WHERE run_id=? AND site_id=?`).get(runId, siteId) as { tokens: number; cost: number };
    return r;
  }

  // ---------- attention ----------
  /** Dedup on unresolved (kind, site_id, ref): update message/created_at instead of duplicating. */
  upsertAttention(kind: AttentionKind, siteId: string | null, ref: string | null, message: string): number {
    const existing = this.db.prepare(`SELECT id FROM attention_items WHERE kind=? AND site_id IS ? AND ref IS ? AND resolved_at IS NULL`)
      .get(kind, siteId, ref) as { id: number } | undefined;
    if (existing) {
      this.db.prepare('UPDATE attention_items SET message=?, created_at=? WHERE id=?').run(message, nowIso(), existing.id);
      return existing.id;
    }
    return Number(this.db.prepare('INSERT INTO attention_items (kind, site_id, ref, message, created_at) VALUES (?,?,?,?,?)')
      .run(kind, siteId, ref, message, nowIso()).lastInsertRowid);
  }

  listAttention(resolved = false): AttentionRow[] {
    return this.db.prepare(`SELECT * FROM attention_items WHERE resolved_at IS ${resolved ? 'NOT ' : ''}NULL ORDER BY created_at DESC`)
      .all() as AttentionRow[];
  }

  getAttention(id: number): AttentionRow | null {
    return (this.db.prepare('SELECT * FROM attention_items WHERE id=?').get(id) as AttentionRow | undefined) ?? null;
  }

  resolveAttention(id: number): void {
    this.db.prepare('UPDATE attention_items SET resolved_at=? WHERE id=? AND resolved_at IS NULL').run(nowIso(), id);
  }

  autoResolveAttention(siteId: string, kinds: AttentionKind[], ref?: string): number {
    const placeholders = kinds.map(() => '?').join(',');
    const refSql = ref === undefined ? '' : ' AND ref IS ?';
    const args: unknown[] = [nowIso(), siteId, ...kinds];
    if (ref !== undefined) args.push(ref);
    return this.db.prepare(`UPDATE attention_items SET resolved_at=? WHERE site_id=? AND kind IN (${placeholders})${refSql} AND resolved_at IS NULL`)
      .run(...args).changes;
  }

  // ---------- audit ----------
  insertAudit(e: { event: string; actor?: string | null; siteId?: string | null; runId?: string | null; details?: unknown }): void {
    this.db.prepare('INSERT INTO audit_log (event, actor, site_id, run_id, details, created_at) VALUES (?,?,?,?,?,?)')
      .run(e.event, e.actor ?? null, e.siteId ?? null, e.runId ?? null, e.details === undefined ? null : JSON.stringify(e.details), nowIso());
  }

  listAudit(limit = 100): Record<string, unknown>[] {
    return this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
  }
}
