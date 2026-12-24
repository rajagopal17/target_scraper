import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ExtractionContext } from '../config/context.js';
import { effectiveBudget } from '../config/load.js';
import type { ScraperConfig, Site } from '../config/schema.js';
import type { Fetcher, SiteSession } from '../browser/types.js';
import type { Repository } from '../db/repository.js';
import { processCandidates, type Enricher } from '../extract/pipeline.js';
import { todayInZone, ZONE } from '../extract/normalize.js';
import type { LlmProvider } from '../llm/types.js';
import type { AuditLogger } from '../log/audit.js';
import type { Logger } from '../log/logger.js';
import { runGrantsGovFeed } from '../feeds/grants-gov.js';
import { enrichFromPdf } from '../pdf/enrich.js';
import type { CredentialProvider, SecretRegistry } from '../security/credentials.js';
import type { SessionStore } from '../security/session-store.js';
import { DiscoveryAgent } from '../skills/discovery.js';
import { executeSkill, type ExecCtx } from '../skills/executor.js';
import { scrubHtml } from '../skills/recording.js';
import type { SkillFile } from '../skills/schema.js';
import { classifyDrift, selfHeal } from '../skills/selfheal.js';
import type { SkillStore } from '../skills/store.js';
import type { ExecuteResult } from '../skills/types.js';
import { BudgetGuard, RunBudget } from './budget.js';
import {
  AbortedError, AuthFailedError, BudgetExceededError, ConflictError, CredentialMissingError, NotFoundError, DriftError, RunInProgressError, SiteBlockedError,
} from './errors.js';
import { emptyCounts, nowIso, type Counts, type RunStatus, type SiteRunStatus } from './types.js';

export interface RunOptions {
  siteIds?: string[];
  dryRun?: boolean;
  trigger: 'cron' | 'api' | 'cli';
  mode?: 'normal' | 'discover';
  /** Ignore the per-site cooldown (config.cooldownHours). */
  force?: boolean;
}

export interface OrchestratorDeps {
  repo: Repository;
  store: SkillStore;
  llm: LlmProvider;
  audit: AuditLogger;
  logger: Logger;
  credentials: CredentialProvider;
  sessionStore: SessionStore;
  secrets: SecretRegistry;
  loadConfig: () => ScraperConfig;
  loadContext: (config: ScraperConfig) => ExtractionContext;
  fetcherFactory: (config: ScraperConfig) => Fetcher;
  fixturesRoot: string;
  /** Root for downloaded feed files (csv_feed sites keep theirs in <dataDir>/<site_id>/). */
  dataDir: string;
  today?: () => string;
}

export interface SiteSummary {
  site_id: string;
  status: SiteRunStatus;
  skill_version: number | null;
  counts: Counts;
  tokens: number;
  cost_usd: number;
  error?: string;
}

/** How long a restart waits for the old run to stop before it answers; the new run still starts after it. */
const RESTART_WAIT_MS = 20_000;
const SKIP_STATUSES = new Set(['blocked', 'needs_manual_login', 'auth_failed']);
const ERROR_STATUSES = new Set<SiteRunStatus>(['error', 'budget_exceeded', 'auth_failed', 'needs_manual_login', 'drift_stopped', 'blocked']);

export class Orchestrator {
  private active: { runId: string; opts: RunOptions; promise: Promise<void>; controller: AbortController } | null = null;
  /** Set while startRun awaits the database, so a second caller is refused before the first has a lock. */
  private starting = false;

  constructor(private readonly d: OrchestratorDeps) {}

  get currentRunId(): string | null {
    return this.active?.runId ?? null;
  }

  /** Acquires the lock (throws RunInProgressError when a run is active), records the run, then runs it in the background. */
  async startRun(opts: RunOptions): Promise<{ runId: string }> {
    const config = this.d.loadConfig();          // hot reload
    const context = this.d.loadContext(config);
    this.d.llm.configure?.(config);
    const runId = randomUUID();
    if (this.active || this.starting) throw new RunInProgressError(this.active?.runId ?? null); // in-process guard in addition to the DB lock
    this.starting = true;
    let locked = false;
    try {
      const { tookOver } = await this.d.repo.acquireLock(runId, this.staleMs(config));
      locked = true;
      if (tookOver) {
        this.d.logger.warn({ runId, previous: tookOver }, 'stale run lock taken over');
        await this.d.audit.record({ event: 'lock_takeover', runId, details: { previous: tookOver } });
      }
      await this.d.repo.createRun({ id: runId, trigger: opts.trigger, dryRun: !!opts.dryRun, contextHash: context.hash });
      await this.d.audit.record({ event: 'run_started', runId, details: { trigger: opts.trigger, dryRun: !!opts.dryRun, siteIds: opts.siteIds ?? null, mode: opts.mode ?? 'normal' } });
    } catch (e) {
      if (locked) await this.d.repo.releaseLock(runId).catch(() => undefined);
      throw e;
    } finally {
      this.starting = false;
    }
    const controller = new AbortController();
    const promise = this.execute(runId, opts, config, context, controller.signal)
      .catch(async (e) => {
        this.d.logger.error({ runId, err: (e as Error).message }, 'run failed');
        await this.d.repo.finishRun(runId, 'failed', { error: (e as Error).message }).catch(() => undefined);
      })
      .finally(async () => {
        await this.d.repo.releaseLock(runId).catch((e) => this.d.logger.error({ runId, err: (e as Error).message }, 'could not release run lock'));
        this.active = null;
      });
    this.active = { runId, opts, promise, controller };
    return { runId };
  }

  async waitForRun(runId?: string): Promise<void> {
    if (this.active && (!runId || this.active.runId === runId)) await this.active.promise;
  }

  /**
   * Stops a run: the current site ends at its next step, later sites are not started, and the run ends `aborted`.
   * Calls already saved stay. Returns at once; the run ends in the background.
   */
  async stopRun(runId: string, by?: string): Promise<void> {
    const a = this.active;
    if (a?.runId === runId) {
      if (a.controller.signal.aborted) return; // already stopping
      await this.d.audit.record({ event: 'run_stop_requested', runId, ...(by ? { actor: by } : {}), details: {} });
      a.controller.abort(new AbortedError());
      return;
    }
    const run = await this.d.repo.getRun(runId);
    if (!run) throw new NotFoundError(`run ${runId}`);
    if (run.status !== 'running') throw new ConflictError('this run has already finished');
    // Still "running" in the database but not here: another process has it, or the service died part-way.
    const lock = await this.d.repo.currentLock();
    if (lock?.run_id === runId && Date.now() - Date.parse(lock.acquired_at) < this.staleMs(this.d.loadConfig())) {
      throw new ConflictError('this run was started outside this service, or the service restarted during it; stop it where it was started, or wait for its lock to expire');
    }
    await this.d.audit.record({ event: 'run_stop_requested', runId, ...(by ? { actor: by } : {}), details: { left_over: true } });
    await this.d.repo.finishRun(runId, 'aborted', { error: 'the scraper stopped before this run finished' });
    await this.d.repo.releaseLock(runId);
  }

  /**
   * Stops the running run, then starts it again with the same sites and options. The cooldown still applies, so a
   * site that already finished is not scraped (or paid for) twice, unless the run was started with `force`.
   * `runId` is null when the old run is still stopping after `waitMs`: the new run then starts once it has.
   */
  async restartRun(runId: string, by?: string, waitMs = RESTART_WAIT_MS): Promise<{ runId: string | null }> {
    const a = this.active;
    if (a?.runId !== runId) {
      if (!(await this.d.repo.getRun(runId))) throw new NotFoundError(`run ${runId}`);
      throw new ConflictError('only a run that is going in this service can be restarted');
    }
    if (a.controller.signal.aborted) throw new ConflictError('this run is already stopping');
    await this.stopRun(runId, by);
    const next = a.promise.then(() => this.startRun({ ...a.opts, trigger: 'api' }));
    next.catch((e) => this.d.logger.error({ runId, err: (e as Error).message }, 'could not start the run again'));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<{ runId: null }>((r) => { timer = setTimeout(() => r({ runId: null }), waitMs); });
    try { return await Promise.race([next, late]); } finally { clearTimeout(timer); }
  }

  private staleMs(config: ScraperConfig): number {
    return (config.budgets.globalCaps.wallClockSecPerRun + 300) * 1000;
  }

  /** SIGTERM: abort the current site, record `aborted`, release the lock. */
  async shutdown(timeoutMs = 30_000): Promise<void> {
    const a = this.active;
    if (!a) return;
    a.controller.abort(new AbortedError());
    await Promise.race([a.promise, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    await this.d.repo.releaseLock(a.runId).catch(() => undefined);
  }

  private today(config: ScraperConfig): string {
    return this.d.today?.() ?? todayInZone(config.timezone);
  }

  private async execute(runId: string, opts: RunOptions, config: ScraperConfig, context: ExtractionContext, signal: AbortSignal): Promise<void> {
    const caps = config.budgets.globalCaps;
    const runBudget = new RunBudget(caps.llmTokensPerRun, caps.wallClockSecPerRun);
    const all = await this.d.repo.listSites();
    const explicit = opts.siteIds?.length ? opts.siteIds : null;
    const sites = explicit
      ? explicit.map((id) => all.find((s) => s.id === id)).filter((s): s is Site => !!s)
      : all.filter((s) => s.enabled);
    const summary: SiteSummary[] = [];
    let aborted = false;
    const fetcher = this.d.fetcherFactory(config);
    try {
      for (const site of sites) {
        const startedAt = nowIso();
        const skip = async (status: SiteRunStatus, error: string) => {
          await this.d.repo.upsertSiteRun({ runId, siteId: site.id, status, counts: emptyCounts(), startedAt, finishedAt: nowIso(), error });
          summary.push({ site_id: site.id, status, skill_version: null, counts: emptyCounts(), tokens: 0, cost_usd: 0, error });
        };
        if (signal.aborted) { aborted = true; await skip('aborted', 'run aborted'); continue; }
        if (runBudget.exhausted()) { await skip('skipped', 'run budget exhausted'); continue; }
        if (!explicit && SKIP_STATUSES.has(site.status)) { await skip('skipped', `site status ${site.status}`); continue; }
        const cooling = opts.dryRun || opts.force ? null : await this.cooldown(site.id, config);
        if (cooling) { this.d.logger.info({ runId, siteId: site.id }, cooling); await skip('skipped', cooling); continue; }
        const r = await this.runSite(site, runId, opts, config, context, fetcher, runBudget, signal, startedAt);
        summary.push(r);
        if (r.status === 'aborted') aborted = true;
      }
    } finally {
      await fetcher.close();
    }
    const today = this.today(config);
    const expiredMarked = opts.dryRun ? 0 : await this.d.repo.markExpired(today);
    const totals = summary.reduce((t, s) => ({
      new: t.new + s.counts.new, updated: t.updated + s.counts.updated,
      tokens: t.tokens + s.tokens, cost_usd: Math.round((t.cost_usd + s.cost_usd) * 1e6) / 1e6,
    }), { new: 0, updated: 0, tokens: 0, cost_usd: 0 });
    const status: RunStatus = aborted ? 'aborted'
      : summary.some((s) => ERROR_STATUSES.has(s.status)) ? 'completed_with_errors' : 'completed';
    await this.d.repo.finishRun(runId, status, { sites: summary, totals, expired_marked: expiredMarked });
    await this.d.audit.record({ event: 'run_finished', runId, details: { status, totals } });
    this.d.logger.info({ runId, status, totals }, 'run finished');
  }

  /** Skip message when the site finished OK less than config.cooldownHours ago (times shown in config.timezone), else null. */
  private async cooldown(siteId: string, config: ScraperConfig): Promise<string | null> {
    if (!config.cooldownHours) return null;
    const last = await this.d.repo.lastOkSiteRun(siteId);
    if (!last) return null;
    const lastAt = DateTime.fromISO(last).setZone(config.timezone);
    const nextAt = lastAt.plus({ hours: config.cooldownHours });
    const now = DateTime.now().setZone(config.timezone);
    if (now >= nextAt) return null;
    const label = config.timezone === 'Asia/Kolkata' ? 'IST' : config.timezone;
    const fmt = (d: DateTime) => `${d.toFormat('yyyy-MM-dd HH:mm')} ${label}`;
    const ago = now.diff(lastAt, 'hours').hours.toFixed(1);
    return `last successful run ${fmt(lastAt)} (${ago}h ago); cooldown ${config.cooldownHours}h, next allowed after ${fmt(nextAt)}; skipping (use --force to override)`;
  }

  private enricher(site: Site, skill: SkillFile | undefined, session: SiteSession, guard: BudgetGuard, config: ScraperConfig, runId: string): Enricher | undefined {
    if (!site.attachments) return undefined;
    return (c, fields) => enrichFromPdf({ config, llm: this.d.llm, logger: this.d.logger }, site, skill, session, guard, c, fields,
      { runId, siteId: site.id, skillVersion: skill?.version, budget: guard });
  }

  private saveDriftFixture(siteId: string, runId: string, html: string | undefined): void {
    if (!html) return;
    try {
      const dir = path.join(this.d.fixturesRoot, siteId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `drift_${runId}.html`), scrubHtml(html), 'utf8');
    } catch (e) {
      this.d.logger.warn({ siteId, err: (e as Error).message }, 'could not save drift fixture');
    }
  }

  private async runSite(site: Site, runId: string, opts: RunOptions, config: ScraperConfig, context: ExtractionContext,
    fetcher: Fetcher, runBudget: RunBudget, signal: AbortSignal, startedAt: string): Promise<SiteSummary> {
    const { repo, store, logger, audit } = this.d;
    const caps = config.budgets.globalCaps;
    const today = this.today(config);
    let status: SiteRunStatus = 'ok';
    let counts: Counts = emptyCounts();
    let skillVersion: number | null = null;
    let error: string | undefined;
    let guard: BudgetGuard | null = null;
    let session: SiteSession | null = null;
    const log = logger.child({ runId, siteId: site.id });
    try {
      if (site.kind === 'csv_feed') {
        // deterministic CSV import: no discovery, skill file, self-heal or LLM (DESIGN.md D14)
        const eff = effectiveBudget(config.budgets.perSiteDefault, caps, site.budgetOverrides, undefined);
        guard = new BudgetGuard(eff.budget, runBudget, Date.now, signal);
        const g = guard;
        const res = await runGrantsGovFeed({ repo, config, logger: log }, {
          site, runId, today, dryRun: !!opts.dryRun, dataDir: this.d.dataDir,
          openSession: async () => (session = await fetcher.open(site.id, { budget: g, respectRobots: true, acceptDownloads: true, signal: g.signal, requestDelayMs: eff.budget.requestDelayMs })),
        });
        counts = res.counts;
        if (res.status === 'skipped') return await this.finishSite(site, runId, startedAt, 'skipped', counts, null, res.message);
        await repo.autoResolveAttention(site.id, ['drift_stopped', 'feed_error', 'blocked']);
        if (site.status !== 'ready') await repo.setSiteStatus(site.id, 'ready');
        return await this.finishSite(site, runId, startedAt, status, counts, null);
      }
      const approved = opts.mode === 'discover' ? null : await store.latestApproved(site.id);
      const eff = effectiveBudget(config.budgets.perSiteDefault, caps, site.budgetOverrides, approved?.skill.budget);
      for (const w of eff.warnings) log.warn(w);

      if (!approved) {
        // F13 discovery (draft + dry run), no writes to projects
        const disc = config.budgets.discovery;
        guard = new BudgetGuard({ ...eff.budget, listingPages: disc.pages, detailPages: disc.pages, totalPages: disc.pages, llmTokens: disc.llmTokens, llmCalls: caps.llmCalls }, runBudget, Date.now, signal);
        session = await fetcher.open(site.id, { budget: guard, respectRobots: site.auth === 'none', signal: guard.signal, requestDelayMs: eff.budget.requestDelayMs });
        const agent = new DiscoveryAgent({
          repo, llm: this.d.llm, store, config, context, logger: log, fixturesRoot: this.d.fixturesRoot, smartModel: config.llm.smart.model,
        });
        const res = await agent.run(site, session, runId, guard, { today, enrich: this.enricher(site, undefined, session, guard, config, runId) });
        skillVersion = res.version ?? null;
        if (res.report.counts) counts = { ...emptyCounts(), seen: res.report.counts.seen, excluded: res.report.counts.excluded, expired: res.report.counts.expired, review: res.report.counts.review, new: res.report.counts.included };
        if (res.status === 'drafted') status = 'discovery_drafted';
        else if (res.status === 'budget_exceeded') {
          status = 'budget_exceeded';
          error = res.error;
          await repo.upsertAttention('budget_exceeded', site.id, 'discovery', `discovery stopped at budget: ${res.error}`);
        } else { status = 'error'; error = res.error; }
        return await this.finishSite(site, runId, startedAt, status, counts, skillVersion, error);
      }

      // approved skill run
      let skill = approved.skill;
      skillVersion = skill.version;
      guard = new BudgetGuard(eff.budget, runBudget, Date.now, signal);
      const storageState = site.auth === 'form' ? await this.d.sessionStore.load(site.id) : null;
      session = await fetcher.open(site.id, { budget: guard, storageState, respectRobots: site.auth === 'none', signal: guard.signal, requestDelayMs: eff.budget.requestDelayMs });
      const ctx: ExecCtx = {
        site, repo, runId, today, logger: log, budget: guard, credentials: this.d.credentials,
        sessionStore: this.d.sessionStore, secrets: this.d.secrets, previousSeen: await repo.previousSeen(site.id, runId),
      };
      let exec: ExecuteResult = await executeSkill(skill, session, ctx);
      const drift = classifyDrift(exec.driftSignals);
      if (drift === 'auth' || drift === 'navigation') {
        throw new DriftError(drift, exec.driftSignals.map((s) => s.detail).join('; '));
      }
      if (drift === 'selector') {
        const reason = exec.driftSignals.map((s) => s.detail).join('; ');
        if (!guard.canConsume('selfHeal') || !exec.firstPageHtml) {
          this.saveDriftFixture(site.id, runId, exec.firstPageHtml);
          throw new DriftError('selector', `${reason} (no self-heal attempts left)`);
        }
        guard.consume('selfHeal');
        const healed = await selfHeal(this.d.llm, skill, exec.driftSignals,
          { url: exec.firstPageUrl ?? site.entryUrl, finalUrl: exec.firstPageUrl ?? site.entryUrl, status: 200, html: exec.firstPageHtml, title: '', fetchedAt: nowIso() },
          { runId, siteId: site.id, budget: guard, skillVersion: skill.version }, config.llm.smart.model);
        if (!healed) {
          this.saveDriftFixture(site.id, runId, exec.firstPageHtml);
          throw new DriftError('selector', `${reason} (self-heal failed)`);
        }
        const v = await store.saveDraft(site.id, healed, 'selfheal', { reason, signals: exec.driftSignals, from_version: skill.version });
        skill = { ...healed, version: v };
        skillVersion = v;
        await audit.record({ event: 'skill_used_unapproved', siteId: site.id, runId, details: { version: v, approved: approved.skill.version } });
        await repo.upsertAttention('unapproved_recipe_used', site.id, `v${v}`, `selector drift (${reason}); self-healed draft v${v} used once in run ${runId}; approve or reject it`);
        exec = await executeSkill(skill, session, { ...ctx, previousSeen: null });
        if (exec.driftSignals.length) throw new DriftError('selector', `healed recipe still drifts: ${exec.driftSignals.map((s) => s.detail).join('; ')}`);
        status = 'unapproved_recipe';
      }
      const pipe = await processCandidates(
        { repo, llm: this.d.llm, config, context, logger: log },
        { candidates: exec.candidates, site, skill, runId, dryRun: !!opts.dryRun, budget: guard, today, enrich: this.enricher(site, skill, session, guard, config, runId) },
      );
      counts = pipe.counts;
      if (counts.review > 0 && !opts.dryRun) await repo.upsertAttention('review_queue', site.id, runId, `${counts.review} item(s) need review for ${site.id}`);
      if (pipe.budgetError?.scope === 'run') runBudget.stopped = true;
      if (pipe.budgetError || exec.stopReason === 'budget') {
        status = 'budget_exceeded';
        error = pipe.budgetError?.message ?? 'page budget reached';
        await repo.upsertAttention('budget_exceeded', site.id, null, `${site.id}: ${error}`);
      }
      if (status === 'ok') {
        await repo.autoResolveAttention(site.id, ['drift_stopped', 'budget_exceeded', 'auth_failed', 'needs_manual_login', 'blocked']);
        if (site.status !== 'ready') await repo.setSiteStatus(site.id, 'ready');
      }
    } catch (e) {
      error = (e as Error).message;
      if (e instanceof AbortedError || signal.aborted) {
        status = 'aborted'; // stopped on purpose: never recorded as a problem with the site
      } else if (e instanceof BudgetExceededError) {
        if (e.scope === 'run') runBudget.stopped = true;
        status = 'budget_exceeded';
        await repo.upsertAttention('budget_exceeded', site.id, null, `${site.id}: ${error}`);
      } else if (e instanceof SiteBlockedError) {
        status = site.auth === 'none' ? 'blocked' : 'needs_manual_login';
        await repo.setSiteStatus(site.id, status === 'blocked' ? 'blocked' : 'needs_manual_login');
        await repo.upsertAttention(status === 'blocked' ? 'blocked' : 'needs_manual_login', site.id, null, `${site.id}: ${error}`);
        await audit.record({ event: 'site_blocked', siteId: site.id, runId, details: { reason: e.reason, message: error } });
      } else if (e instanceof CredentialMissingError || e instanceof AuthFailedError) {
        status = 'auth_failed';
        await repo.setSiteStatus(site.id, 'auth_failed');
        await repo.upsertAttention('auth_failed', site.id, null, `${site.id}: ${error}`);
      } else if (e instanceof DriftError) {
        status = 'drift_stopped';
        await repo.upsertAttention('drift_stopped', site.id, null, site.kind === 'csv_feed'
          ? `${site.id}: ${error}. Update src/feeds/grants-gov.ts to match the site.`
          : `${site.id} ${e.driftClass} drift: ${error}. Trigger POST /api/v1/sites/${site.id}/discover for a new draft.`);
      } else {
        status = 'error';
        log.error({ err: error, stack: (e as Error).stack }, 'site failed');
        if (site.kind === 'csv_feed') await repo.upsertAttention('feed_error', site.id, null, `${site.id}: ${error}`);
      }
      if (e instanceof DriftError && e.driftClass !== 'selector') {
        try { this.saveDriftFixture(site.id, runId, (await session?.snapshot())?.html); } catch { /* ignore */ }
      }
    } finally {
      guard?.dispose();
      await session?.close().catch(() => undefined);
    }
    return await this.finishSite(site, runId, startedAt, status, counts, skillVersion, error);
  }

  private async finishSite(site: Site, runId: string, startedAt: string, status: SiteRunStatus, counts: Counts,
    skillVersion: number | null, error?: string): Promise<SiteSummary> {
    const t = await this.d.repo.runTokenTotals(runId, site.id);
    const cost = Math.round(t.cost * 1e6) / 1e6;
    await this.d.repo.upsertSiteRun({ runId, siteId: site.id, skillVersion, status, counts, tokens: t.tokens, costUsd: cost, error: error ?? null, startedAt, finishedAt: nowIso() });
    this.d.logger.info({ runId, siteId: site.id, status, counts, tokens: t.tokens, finished_ist: DateTime.now().setZone(ZONE).toFormat('yyyy-MM-dd HH:mm:ss') }, 'site finished');
    return { site_id: site.id, status, skill_version: skillVersion, counts, tokens: t.tokens, cost_usd: cost, ...(error ? { error } : {}) };
  }
}
