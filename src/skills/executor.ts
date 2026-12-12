import type { Site } from '../config/schema.js';
import type { BudgetGuard } from '../core/budget.js';
import {
  AuthFailedError, BudgetExceededError, CredentialMissingError, NavigationError, RobotsDisallowedError, SiteBlockedError,
} from '../core/errors.js';
import type { Repository } from '../db/repository.js';
import type { PageSnapshot, SiteSession } from '../browser/types.js';
import { cleanHtml } from '../extract/cleaner.js';
import { dedupHash } from '../extract/dedup.js';
import { collapse, parseHtml, safeQuery } from '../extract/dom.js';
import { isUnchangedKnown } from '../extract/item-cache.js';
import { absolutize } from '../extract/url.js';
import type { Logger } from '../log/logger.js';
import type { Credential, CredentialProvider, SecretRegistry } from '../security/credentials.js';
import type { SessionStore } from '../security/session-store.js';
import { extractHtmlItems, extractJsonItems, extractRssItems, FIELD_KEYS } from './extract-items.js';
import { renderTemplate, type SkillFile, type SkillStep } from './schema.js';
import type { Candidate, DriftSignal, ExecuteResult } from './types.js';

export interface ExecCtx {
  site: Site;
  repo: Repository;
  runId: string;
  today: string;
  logger: Logger;
  budget?: BudgetGuard;
  credentials?: CredentialProvider;
  sessionStore?: SessionStore;
  secrets?: SecretRegistry;
  previousSeen?: number | null;
  /** Dry-run / discovery limits (on top of the budget). */
  maxListingPages?: number;
  maxDetailPages?: number;
}

const MANDATORY = ['project_name', 'related_url'] as const;

class StepFailed extends Error {}

async function runStep(step: SkillStep, session: SiteSession, vars: Parameters<typeof renderTemplate>[1]): Promise<PageSnapshot | null> {
  const t = step.timeoutMs ?? 15_000;
  switch (step.action) {
    case 'goto':
      return session.goto(renderTemplate(step.url!, vars), 'listing');
    case 'click':
      if (!(await session.waitFor(step.selector!, t))) throw new StepFailed(`selector not found: ${step.selector}`);
      return session.click(step.selector!, { timeoutMs: t });
    case 'wait_for':
      if (!(await session.waitFor(step.selector!, t))) throw new StepFailed(`wait_for timed out: ${step.selector}`);
      return session.snapshot();
    case 'fill':
    case 'select':
      if (!(await session.waitFor(step.selector!, t))) throw new StepFailed(`selector not found: ${step.selector}`);
      await session.fill(step.selector!, renderTemplate(step.value ?? '', vars), { timeoutMs: t });
      return null;
    case 'press':
      await session.press(step.selector!, step.key ?? 'Enter');
      return session.snapshot();
  }
}

/** Form login with session reuse. Returns an auth drift signal if the login form changed. */
async function authenticate(skill: SkillFile, session: SiteSession, ctx: ExecCtx): Promise<DriftSignal | null> {
  const auth = skill.auth;
  if (auth.type !== 'form') return null;
  const { site } = ctx;
  await session.goto(renderTemplate(auth.login_url!, { today: ctx.today }), 'listing');
  if (await session.exists(auth.success_check!.selector)) return null; // stored session still valid
  if (!site.credentialRef) throw new CredentialMissingError('(none)');
  const cred: Credential = await ctx.credentials!.get(site.credentialRef, { siteId: site.id, runId: ctx.runId });
  ctx.secrets?.add(cred);
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.budget?.consume('login');
    if (attempt > 0) await session.goto(renderTemplate(auth.login_url!, { today: ctx.today }), 'listing');
    for (const step of auth.steps ?? []) {
      try {
        await runStep(step, session, { today: ctx.today, cred });
      } catch (e) {
        if (e instanceof StepFailed) return { kind: 'auth', detail: `login form changed: ${e.message}`, selectors: step.selector ? [step.selector] : [] };
        throw e;
      }
    }
    if (await session.waitFor(auth.success_check!.selector, 15_000)) {
      if (ctx.sessionStore) await ctx.sessionStore.save(site.id, await session.storageState());
      return null;
    }
  }
  await ctx.sessionStore?.clear(site.id);
  throw new AuthFailedError(`login to ${site.id} failed: success_check not satisfied after retry`);
}

export function checkDrift(skill: SkillFile, html: string | null, items: Candidate[], previousSeen: number | null | undefined): DriftSignal[] {
  const signals: DriftSignal[] = [];
  const doc = html ? parseHtml(html) : null;
  const text = doc ? collapse(doc.body?.textContent) : '';
  for (const sig of skill.drift_signatures) {
    if (sig.type === 'selector_present' && doc && !safeQuery(doc, sig.selector)) {
      signals.push({ kind: 'navigation', detail: `landmark missing: ${sig.selector}`, selectors: [sig.selector] });
    } else if (sig.type === 'text_present' && doc && !text.toLowerCase().includes(sig.text.toLowerCase())) {
      signals.push({ kind: 'navigation', detail: `landmark text missing: "${sig.text}"` });
    } else if (sig.type === 'min_items' && items.length < sig.value && (previousSeen ?? 1) > 0) {
      signals.push({ kind: 'selector', detail: `min_items ${sig.value} not met (${items.length})`, selectors: [skill.listing.item_selector ?? skill.listing.json_path ?? ''] });
    }
  }
  if (items.length === 0 && (previousSeen ?? 0) > 0 && !signals.some((s) => s.kind === 'selector')) {
    signals.push({ kind: 'selector', detail: `zero_items (previous run saw ${previousSeen})`, selectors: [skill.listing.item_selector ?? ''] });
  }
  if (items.length) {
    for (const f of MANDATORY) {
      const m = skill.listing.fields[f];
      if (!m || m.fallback === 'llm') continue;
      const nullRate = items.filter((i) => !i.fields[f]).length / items.length;
      if (nullRate > 0.5) signals.push({ kind: 'selector', detail: `mapping_null_rate ${f} ${(nullRate * 100).toFixed(0)}%`, selectors: [m.selector ?? ''] });
    }
  }
  return signals;
}

async function isKnownOrExpired(c: Candidate, ctx: ExecCtx): Promise<'known' | 'expired' | null> {
  if (c.fields.deadline && c.fields.deadline < ctx.today) return 'expired';
  if (await isUnchangedKnown(ctx.repo, ctx.site.id, c.url, c.itemHash)) return 'known';
  if (c.fields.project_name && c.fields.related_url && await ctx.repo.isKnown(ctx.site.id, dedupHash(ctx.site.id, c.fields.project_name, c.fields.related_url))) return 'known';
  return null;
}

function withPageParam(url: string, name: string, value: number): string {
  const u = new URL(url);
  u.searchParams.set(name, String(value));
  return u.toString();
}

/** F10: execute an approved (or draft, in dry-run) skill deterministically. */
export async function executeSkill(skill: SkillFile, session: SiteSession, ctx: ExecCtx): Promise<ExecuteResult> {
  const res: ExecuteResult = { candidates: [], pagesVisited: 0, driftSignals: [], stoppedEarly: false };
  const { site, logger } = ctx;
  const listing = skill.listing;

  // 1) auth
  const authSig = await authenticate(skill, session, ctx);
  if (authSig) {
    res.driftSignals.push(authSig);
    res.stoppedEarly = true;
    res.stopReason = 'drift';
    return res;
  }

  // 2) navigation (html listings); json/rss listings are fetched directly
  let snap: PageSnapshot | null = null;
  if (listing.source === 'html') {
    const steps: SkillStep[] = skill.navigation.length ? skill.navigation : [{ action: 'goto', url: site.entryUrl }];
    for (const step of steps) {
      try {
        snap = (await runStep(step, session, { today: ctx.today })) ?? snap;
      } catch (e) {
        if (e instanceof RobotsDisallowedError) { res.stoppedEarly = true; res.stopReason = 'robots'; return res; }
        if (e instanceof BudgetExceededError || e instanceof SiteBlockedError) throw e;
        if (step.optional) continue;
        if (e instanceof StepFailed || e instanceof NavigationError) {
          res.driftSignals.push({ kind: 'navigation', detail: `navigation step ${step.action} failed: ${(e as Error).message}`, selectors: step.selector ? [step.selector] : [] });
          res.stoppedEarly = true;
          res.stopReason = 'drift';
          try { const s = await session.snapshot(); res.firstPageHtml = s.html; res.firstPageUrl = s.finalUrl; } catch { /* ignore */ }
          return res;
        }
        throw e;
      }
    }
    snap ??= await session.snapshot();
  }

  // 3–5) listing pages + early stop + pagination
  const maxPages = Math.min(listing.pagination.max_pages, ctx.maxListingPages ?? Infinity);
  const seen = new Set<string>();
  let jsonOffset = 0;
  for (let page = 1; page <= maxPages; page++) {
    let items: Candidate[];
    try {
      if (listing.source === 'html') {
        items = extractHtmlItems(snap!.html, snap!.finalUrl, listing);
      } else {
        let url = renderTemplate(listing.url!, { today: ctx.today, page });
        const pg = listing.pagination;
        if (pg.type === 'url_param' && pg.url_param) url = withPageParam(url, pg.url_param.name, pg.url_param.start + (page - 1) * pg.url_param.step);
        if (pg.type === 'json_offset' && pg.json_offset) url = withPageParam(url, pg.json_offset.param, jsonOffset);
        ctx.budget?.consume('listingPage');
        if (listing.source === 'json') items = extractJsonItems(await session.fetchJson(url), url, listing);
        else items = extractRssItems((await session.fetchText(url)).text, url, listing);
        if (page === 1) res.firstPageUrl = url;
      }
    } catch (e) {
      if (e instanceof BudgetExceededError && e.kind === 'listingPage') { res.stoppedEarly = true; res.stopReason = 'budget'; break; }
      throw e;
    }
    res.pagesVisited++;
    if (page === 1) {
      if (snap) { res.firstPageHtml = snap.html; res.firstPageUrl = snap.finalUrl; }
      res.driftSignals.push(...checkDrift(skill, snap?.html ?? null, items, ctx.previousSeen));
      if (res.driftSignals.length) { res.stoppedEarly = true; res.stopReason = 'drift'; return res; }
    }
    const fresh = items.filter((c) => !seen.has(c.url));
    if (page > 1 && fresh.length === 0) break; // pagination produced nothing new
    for (const c of fresh) { seen.add(c.url); res.candidates.push(c); }

    if (listing.sort !== 'unknown' && fresh.length) {
      const states: ('known' | 'expired' | null)[] = [];
      for (const c of fresh) states.push(await isKnownOrExpired(c, ctx));
      if (states.every((s) => s !== null)) {
        res.stoppedEarly = true;
        res.stopReason = states.every((s) => s === 'expired') ? 'expired_page' : 'known_page';
        break;
      }
    }
    if (page === maxPages) { if (listing.pagination.type !== 'none') { res.stoppedEarly = true; res.stopReason = 'max_pages'; } break; }

    // next page
    const pg = listing.pagination;
    try {
      if (pg.type === 'none') break;
      if (listing.source !== 'html') {
        if (pg.type === 'json_offset') jsonOffset += pg.json_offset?.size ?? items.length;
        if (items.length === 0) break;
        continue;
      }
      if (pg.type === 'url_param' && pg.url_param) {
        const next = withPageParam(snap!.finalUrl, pg.url_param.name, pg.url_param.start + page * pg.url_param.step);
        snap = await session.goto(next, 'listing');
      } else if (pg.type === 'next_button' || pg.type === 'load_more') {
        const doc = parseHtml(snap!.html, snap!.finalUrl);
        const el = pg.selector ? safeQuery(doc, pg.selector) : null;
        if (!el || el.hasAttribute('disabled') || /disabled/.test(el.getAttribute('class') ?? '')) break;
        const href = absolutize(el.getAttribute('href'), snap!.finalUrl);
        if (pg.type === 'next_button' && href && !/#$/.test(href) && href !== snap!.finalUrl) snap = await session.goto(href, 'listing');
        else snap = await session.click(pg.selector!, { kind: 'listing' });
      } else if (pg.type === 'scroll') {
        snap = await session.scroll(listing.item_selector!); // list grows in place; `fresh` below drops rows already seen
      } else {
        break;
      }
    } catch (e) {
      if (e instanceof BudgetExceededError && e.kind === 'listingPage') { res.stoppedEarly = true; res.stopReason = 'budget'; break; }
      if (e instanceof RobotsDisallowedError || e instanceof NavigationError) { logger.warn({ siteId: site.id, err: (e as Error).message }, 'pagination stopped'); break; }
      throw e;
    }
  }

  // 6) detail pages
  if (skill.detail.open !== 'never') {
    const llmFields = FIELD_KEYS.filter((k) => listing.fields[k]?.fallback === 'llm' || !listing.fields[k]);
    let opened = 0;
    for (const c of res.candidates) {
      const needed = skill.detail.open === 'always' || llmFields.some((k) => c.fields[k] === null || c.fields[k] === undefined);
      if (!needed) continue;
      if (/\.pdf($|\?)/i.test(c.url)) continue; // attachments are handled by F12
      if (c.fields.deadline && c.fields.deadline < ctx.today) continue; // will be dropped anyway
      if (await isUnchangedKnown(ctx.repo, site.id, c.url, c.itemHash)) continue;
      if (opened >= (ctx.maxDetailPages ?? Infinity) || (ctx.budget && !ctx.budget.canConsume('detailPage'))) {
        res.stoppedEarly = true;
        res.stopReason = 'budget';
        break;
      }
      try {
        const d = await session.goto(c.url, 'detail');
        opened++;
        let html = d.html;
        if (skill.detail.content_selector) {
          const el = safeQuery(parseHtml(d.html, d.finalUrl), skill.detail.content_selector);
          if (el) html = `<html><body><main>${el.outerHTML}</main></body></html>`;
        }
        c.detail = cleanHtml(html, { baseUrl: d.finalUrl, mode: 'detail' });
        c.detailHtml = d.html;
        c.detailUrl = d.finalUrl;
      } catch (e) {
        if (e instanceof SiteBlockedError) throw e;
        if (e instanceof BudgetExceededError) {
          if (e.kind === 'detailPage' || e.kind === 'pages') { res.stoppedEarly = true; res.stopReason = 'budget'; break; }
          throw e;
        }
        logger.warn({ siteId: site.id, url: c.url, err: (e as Error).message }, 'detail page skipped');
      }
    }
  }
  return res;
}
