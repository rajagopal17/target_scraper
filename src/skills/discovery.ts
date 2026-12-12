import path from 'node:path';
import { z } from 'zod';
import type { ExtractionContext } from '../config/context.js';
import type { ScraperConfig, Site } from '../config/schema.js';
import type { BudgetGuard } from '../core/budget.js';
import { BudgetExceededError, NavigationError, RobotsDisallowedError } from '../core/errors.js';
import { nowIso, type Project12 } from '../core/types.js';
import type { Repository } from '../db/repository.js';
import type { NetworkLog, PageSnapshot, SiteSession } from '../browser/types.js';
import { cleanHtml, htmlSkeleton } from '../extract/cleaner.js';
import { parseHtml, safeQuery, collapse } from '../extract/dom.js';
import { processCandidates, type Enricher } from '../extract/pipeline.js';
import { absolutize } from '../extract/url.js';
import type { LlmProvider } from '../llm/types.js';
import type { Logger } from '../log/logger.js';
import { executeSkill } from './executor.js';
import { extractJsonItems, extractRssItems, validateListingOnHtml } from './extract-items.js';
import { LISTING_PROPOSAL_RULES, ListingProposal, proposalToListing, type ListingProposalT } from './proposal.js';
import { RecordingSession } from './recording.js';
import { validateSkill, type SkillFile, type SkillStep } from './schema.js';
import type { SkillStore } from './store.js';

export interface DryRunReport {
  tier: number;
  pages_visited: number;
  sample_rows: Project12[];
  counts: { seen: number; included: number; excluded: number; expired: number; review: number };
  exclusions: { project_name: string | null; reason: string }[];
  fill_rate: Record<string, number>;
  known_items_for_confirmation: Project12[];
  fixtures_saved: string[];
  tokens: number;
  cost_usd: number;
  partial?: boolean;
  notes?: string[];
}

export interface DiscoveryDeps {
  repo: Repository;
  llm: LlmProvider;
  store: SkillStore;
  config: ScraperConfig;
  context: ExtractionContext;
  logger: Logger;
  fixturesRoot: string;
  smartModel: string;
}

export interface DiscoveryResult {
  status: 'drafted' | 'budget_exceeded' | 'failed';
  version?: number;
  report: Partial<DryRunReport>;
  error?: string;
}

const NavDecision = z.object({
  is_listing_page: z.boolean(),
  action: z.enum(['follow_link', 'done', 'give_up']),
  link_index: z.number().int().nullable(),
  reason: z.string(),
});

const FeedDecision = z.object({ is_tender_feed: z.boolean(), reason: z.string() });

const JsonProposal = z.object({
  use: z.boolean(),
  response_index: z.number().int(),
  json_path: z.string(),
  fields: z.object({
    project_name: z.string().nullable(),
    related_url: z.string().nullable(),
    location: z.string().nullable(),
    deadline: z.string().nullable(),
    published_date: z.string().nullable(),
  }),
  pagination: z.object({ type: z.enum(['json_offset', 'url_param', 'none']), param: z.string().nullable(), start: z.number().nullable() }),
  sort: z.enum(['newest_first', 'deadline_asc', 'unknown']),
  reason: z.string(),
});

const MAX_HOPS = 5;
const DRY_RUN_LISTING_PAGES = 3;
const DRY_RUN_DETAIL_PAGES = 10;

function linkList(html: string, base: string): { text: string; href: string }[] {
  const doc = parseHtml(html, base);
  const out: { text: string; href: string }[] = [];
  const seen = new Set<string>();
  for (const a of [...doc.querySelectorAll('a[href]')]) {
    const href = absolutize(a.getAttribute('href'), base);
    const text = collapse(a.textContent).slice(0, 100);
    if (!href || !text || seen.has(href)) continue;
    seen.add(href);
    out.push({ text, href });
    if (out.length >= 150) break;
  }
  return out;
}

/** Arrays of objects with title-like and date-like keys found in captured XHR/fetch JSON. */
export function findJsonListings(log: NetworkLog): { index: number; url: string; path: string; sample: unknown[] }[] {
  const out: { index: number; url: string; path: string; sample: unknown[] }[] = [];
  log.entries.forEach((e, index) => {
    const walk = (node: unknown, p: string, depth: number) => {
      if (depth > 4 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        const objs = node.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[];
        if (objs.length >= 3) {
          const keys = Object.keys(objs[0]).join(' ');
          if (/title|name|subject/i.test(keys) && /date|deadline|closing|published|created/i.test(keys)) {
            out.push({ index, url: e.url, path: `${p}[*]`, sample: objs.slice(0, 3) });
            return;
          }
        }
        return;
      }
      for (const [k, v] of Object.entries(node)) walk(v, /^[A-Za-z_$][\w$]*$/.test(k) ? `${p}.${k}` : `${p}['${k}']`, depth + 1);
    };
    walk(e.body, '$', 0);
  });
  return out;
}

export function fillRates(rows: Project12[]): Record<string, number> {
  const keys = ['project_name', 'related_url', 'location', 'sector', 'expertise', 'consultant_type',
    'engagement_period_months', 'published_date', 'deadline'] as const;
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = rows.length ? Math.round((rows.filter((r) => r[k] !== null && r[k] !== '').length / rows.length) * 100) / 100 : 0;
  return out;
}

function pickForConfirmation(rows: Project12[]): Project12[] {
  if (rows.length <= 5) return rows;
  const idx = [0, Math.floor(rows.length / 4), Math.floor(rows.length / 2), Math.floor((3 * rows.length) / 4), rows.length - 1];
  return [...new Set(idx)].map((i) => rows[i]);
}

export class DiscoveryAgent {
  constructor(private readonly d: DiscoveryDeps) {}

  private ctx(site: Site, runId: string, budget: BudgetGuard) {
    return { runId, siteId: site.id, budget };
  }

  async run(site: Site, rawSession: SiteSession, runId: string, budget: BudgetGuard, opts: { today: string; enrich?: Enricher } ): Promise<DiscoveryResult> {
    const session = new RecordingSession(rawSession);
    const notes: string[] = [];
    const report: Partial<DryRunReport> = { pages_visited: 0, notes };
    let skill: SkillFile | null = null;
    let listingSnap: PageSnapshot | undefined;
    try {
      // 1) tier 1 probe: feeds
      skill = await this.probeFeeds(site, session, runId, budget, notes);

      // 2) load entry with network capture, navigate with the hint
      let navSteps: SkillStep[] = [];
      if (!skill) {
        const network = session.captureNetwork();
        let snap = await session.goto(site.entryUrl, 'listing');
        navSteps.push({ action: 'goto', url: site.entryUrl });
        if (/type=["']?password/i.test(snap.html)) notes.push('login form present on entry page; public content only (auth: none)');
        const blocked = new Set<string>();
        for (let hop = 0; hop < MAX_HOPS; hop++) {
          const links = linkList(snap.html, snap.finalUrl).filter((l) => !blocked.has(l.href));
          const avoid = blocked.size
            ? `\nThese links may NOT be used (robots.txt disallows them or they are unreachable): ${[...blocked].join(', ')}. Choose a different public source if one exists, otherwise give_up.`
            : '';
          const page = cleanHtml(snap.html, { baseUrl: snap.finalUrl, mode: 'listing', maxChars: 12_000 }).markdown;
          const res = await this.d.llm.complete({
            tier: 'smart', purpose: 'discovery', schemaName: 'nav_decision',
            system: `You navigate a website to reach the LISTING page of procurement/consulting/grant opportunities described by a hint.
Decide whether the current page already IS that listing (a list of multiple opportunities with titles/links). If not, choose the single link (by index) most likely to lead there. Prefer public pages; never choose login/register links.`,
            user: `hint: ${site.hint ?? '(none)'}${avoid}\ncurrent url: ${snap.finalUrl}\ntitle: ${snap.title}\n\npage (markdown, truncated):\n${page}\n\nlinks:\n${links.map((l, i) => `${i}: ${l.text} -> ${l.href}`).join('\n')}`,
            schema: NavDecision,
          }, this.ctx(site, runId, budget));
          if (res.data.is_listing_page || res.data.action === 'done') break;
          if (res.data.action === 'give_up' || res.data.link_index === null || !links[res.data.link_index]) {
            notes.push(`navigation gave up: ${res.data.reason}`);
            break;
          }
          const target = links[res.data.link_index];
          try {
            snap = await session.goto(target.href, 'listing');
          } catch (e) {
            if (!(e instanceof RobotsDisallowedError || e instanceof NavigationError)) throw e;
            // never crawl a disallowed page: drop the link and let the model pick another public source
            blocked.add(target.href);
            notes.push(`${e instanceof RobotsDisallowedError ? 'robots.txt disallows' : 'could not open'} ${target.href}; looked for another public source`);
            continue;
          }
          navSteps = [{ action: 'goto', url: target.href }];
          if (/type=["']?password/i.test(snap.html) && site.auth === 'none') notes.push(`login wall seen at ${snap.finalUrl}; using public content only`);
        }
        listingSnap = snap;

        // 3) tier 2: site's own JSON
        skill = await this.tryJson(site, network, runId, budget, notes);
        // 4) tier 3/4: HTML selectors
        if (!skill) {
          const diag: ProposalDiag = { attempts: [] };
          const proposal = await proposeListing(this.d.llm, snap, { runId, siteId: site.id, budget }, 'discovery', `hint: ${site.hint ?? ''}`, diag);
          if (!proposal) {
            const last = diag.attempts[diag.attempts.length - 1];
            return {
              status: 'failed', report,
              error: `could not find working listing selectors on ${snap.finalUrl}${last ? ` (last try item_selector "${last.item_selector}": ${last.errors.join('; ')})` : ''}${notes.length ? ` | notes: ${notes.join(' | ')}` : ''}`,
            };
          }
          const listing = proposalToListing(proposal);
          const steps: SkillStep[] = [...navSteps, { action: 'wait_for', selector: listing.item_selector!, timeoutMs: 20_000 }];
          const sigs: SkillFile['drift_signatures'] = [];
          if (proposal.landmark_selector && safeQuery(parseHtml(snap.html), proposal.landmark_selector)) {
            sigs.push({ type: 'selector_present', selector: proposal.landmark_selector, where: 'listing' });
          }
          sigs.push({ type: 'min_items', value: 1, where: 'listing_first_page' });
          if (proposal.landmark_text && collapse(parseHtml(snap.html).body?.textContent).toLowerCase().includes(proposal.landmark_text.toLowerCase())) {
            sigs.push({ type: 'text_present', text: proposal.landmark_text, where: 'listing' });
          }
          if (/#[A-Za-z]/.test(snap.finalUrl) && !/#(current|top|main|content)$/i.test(snap.finalUrl)) listing.fragment_routed = true;
          skill = validateSkill({
            site_id: site.id, version: 1, tier: proposal.pagination.type === 'load_more' ? 4 : 3,
            generated_by: { origin: 'discovery', model: this.d.smartModel, at: nowIso() },
            auth: { type: 'none' }, navigation: steps, listing,
            detail: { open: proposal.detail_open, ...(proposal.content_selector ? { content_selector: proposal.content_selector } : {}) },
            attachments: { enabled: site.attachments, ...(site.attachments ? { link_selector: "a[href$='.pdf'], a[href*='.pdf?']" } : {}) },
            drift_signatures: sigs,
            notes: [proposal.notes, ...notes].filter(Boolean).join(' | '),
          });
        }
      }

      // 7) dry run (no writes to projects)
      const exec = await executeSkill(skill, session, {
        site, repo: this.d.repo, runId, today: opts.today, logger: this.d.logger, budget,
        maxListingPages: DRY_RUN_LISTING_PAGES, maxDetailPages: DRY_RUN_DETAIL_PAGES,
      });
      report.pages_visited = session.listing.length + session.detail.length;
      if (exec.driftSignals.length) notes.push(`dry-run drift: ${exec.driftSignals.map((s) => s.detail).join('; ')}`);
      const pipe = await processCandidates(
        { repo: this.d.repo, llm: this.d.llm, config: this.d.config, context: this.d.context, logger: this.d.logger },
        { candidates: exec.candidates, site, skill, runId, dryRun: true, budget, today: opts.today, enrich: opts.enrich },
      );
      Object.assign(report, this.buildReport(skill, pipe, budget, report));
      if (pipe.budgetError) { report.partial = true; notes.push(`dry run stopped: ${pipe.budgetError.message}`); }
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) throw e;
      report.partial = true;
      notes.push(`discovery stopped at budget: ${e.message}`);
      if (!skill) {
        report.tokens = budget.tokens();
        return { status: 'budget_exceeded', report, error: e.message };
      }
    }

    // 8–10) fixtures + draft
    try {
      report.fixtures_saved = session.saveFixtures(path.join(this.d.fixturesRoot, site.id), listingSnap);
    } catch (e) {
      this.d.logger.warn({ siteId: site.id, err: (e as Error).message }, 'could not save fixtures');
      report.fixtures_saved = [];
    }
    report.tokens = budget.tokens();
    report.cost_usd = Math.round((await this.d.repo.runTokenTotals(runId, site.id)).cost * 1e6) / 1e6;
    const version = await this.d.store.saveDraft(site.id, skill, 'discovery', report);
    return { status: 'drafted', version, report };
  }

  private buildReport(skill: SkillFile, pipe: Awaited<ReturnType<typeof processCandidates>>, budget: BudgetGuard, prev: Partial<DryRunReport>): Partial<DryRunReport> {
    return {
      tier: skill.tier,
      pages_visited: prev.pages_visited ?? 0,
      sample_rows: pipe.rows.slice(0, 10),
      counts: { seen: pipe.counts.seen, included: pipe.rows.length, excluded: pipe.counts.excluded, expired: pipe.counts.expired, review: pipe.counts.review },
      exclusions: pipe.exclusions.slice(0, 50).map((e) => ({ project_name: e.project_name, reason: e.reason })),
      fill_rate: fillRates(pipe.rows),
      known_items_for_confirmation: pickForConfirmation(pipe.rows),
      tokens: budget.tokens(),
      cost_usd: 0,
    };
  }

  private async probeFeeds(site: Site, session: SiteSession, runId: string, budget: BudgetGuard, notes: string[]): Promise<SkillFile | null> {
    const origin = new URL(site.entryUrl).origin;
    const candidates = new Set<string>();
    try {
      const robots = await session.fetchText(`${origin}/robots.txt`);
      if (robots.status === 200) for (const m of robots.text.matchAll(/^sitemap:\s*(\S+)/gim)) notes.push(`sitemap: ${m[1]}`);
    } catch { /* ignore */ }
    try {
      const entry = await session.fetchText(site.entryUrl);
      for (const m of entry.text.matchAll(/<link[^>]+type=["']application\/(rss|atom)\+xml["'][^>]*>/gi)) {
        const href = /href=["']([^"']+)["']/i.exec(m[0])?.[1];
        const abs = absolutize(href, site.entryUrl);
        if (abs) candidates.add(abs);
      }
    } catch { /* ignore */ }
    for (const p of ['/feed', '/rss']) candidates.add(origin + p);
    for (const url of [...candidates].slice(0, 4)) {
      let text: string;
      try {
        const r = await session.fetchText(url);
        if (r.status !== 200 || !/xml|rss|atom/i.test(r.contentType + r.text.slice(0, 200))) continue;
        text = r.text;
      } catch { continue; }
      const emptyListing = { source: 'rss' as const, url, sort: 'unknown' as const, pagination: { type: 'none' as const, max_pages: 1 }, fields: {} };
      const items = extractRssItems(text, url, emptyListing as SkillFile['listing']);
      const good = items.filter((i) => i.fields.project_name && i.fields.related_url);
      if (good.length < 3) continue;
      const dec = await this.d.llm.complete({
        tier: 'smart', purpose: 'discovery', schemaName: 'feed_decision',
        system: 'Decide whether a feed lists procurement, consulting, tender or grant opportunities (not news/blog posts) matching a hint.',
        user: `hint: ${site.hint ?? ''}\nfeed: ${url}\ntitles:\n${good.slice(0, 10).map((g) => `- ${g.fields.project_name}`).join('\n')}`,
        schema: FeedDecision,
      }, this.ctx(site, runId, budget));
      if (!dec.data.is_tender_feed) { notes.push(`feed ${url} rejected: ${dec.data.reason}`); continue; }
      return validateSkill({
        site_id: site.id, version: 1, tier: 1,
        generated_by: { origin: 'discovery', model: this.d.smartModel, at: nowIso() },
        auth: { type: 'none' }, navigation: [],
        listing: { source: 'rss', url, sort: 'newest_first', pagination: { type: 'none', max_pages: 1 },
          fields: { sector: { fallback: 'llm' }, expertise: { fallback: 'llm' }, consultant_type: { fallback: 'llm' }, engagement_period_months: { fallback: 'llm' }, deadline: { fallback: 'llm' }, location: { fallback: 'llm' } } },
        detail: { open: 'when_needed' }, attachments: { enabled: site.attachments },
        drift_signatures: [{ type: 'min_items', value: 1, where: 'listing_first_page' }],
        notes: `tier 1 feed: ${dec.data.reason}`,
      });
    }
    return null;
  }

  private async tryJson(site: Site, network: NetworkLog, runId: string, budget: BudgetGuard, notes: string[]): Promise<SkillFile | null> {
    const found = findJsonListings(network);
    if (!found.length) return null;
    const res = await this.d.llm.complete({
      tier: 'smart', purpose: 'discovery', schemaName: 'json_proposal',
      system: `You map a website's own JSON API response to opportunity fields. Field values are JSONPath expressions RELATIVE to one item (e.g. "$.title"). Set use=false if none of the responses is a listing of opportunities, or if items lack a usable absolute URL/link field.`,
      user: `hint: ${site.hint ?? ''}\ncandidate responses:\n${found.slice(0, 5).map((f, i) => `#${i} url=${f.url} path=${f.path}\nsample=${JSON.stringify(f.sample).slice(0, 3000)}`).join('\n\n')}`,
      schema: JsonProposal,
    }, this.ctx(site, runId, budget));
    const p = res.data;
    const chosen = found[p.response_index];
    if (!p.use || !chosen) return null;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p.fields)) fields[k] = v ? { json_path: v, ...(k.endsWith('date') || k === 'deadline' ? { parse: 'date' } : {}) } : { fallback: 'llm' };
    for (const k of ['sector', 'expertise', 'consultant_type', 'engagement_period_months']) fields[k] = { fallback: 'llm' };
    const listing = {
      source: 'json' as const, url: chosen.url, json_path: p.json_path || chosen.path, sort: p.sort,
      pagination: p.pagination.type === 'none' || !p.pagination.param ? { type: 'none' as const, max_pages: 1 }
        : p.pagination.type === 'url_param' ? { type: 'url_param' as const, url_param: { name: p.pagination.param, start: p.pagination.start ?? 1, step: 1 }, max_pages: 10 }
          : { type: 'json_offset' as const, json_offset: { param: p.pagination.param }, max_pages: 10 },
      fields: fields as SkillFile['listing']['fields'],
    };
    const items = extractJsonItems(network.entries[chosen.index].body, chosen.url, listing as SkillFile['listing']);
    const okRate = items.length ? items.filter((i) => i.fields.project_name && i.fields.related_url).length / items.length : 0;
    if (okRate < 0.9) { notes.push(`json listing at ${chosen.url} rejected: name/url fill ${(okRate * 100).toFixed(0)}%`); return null; }
    return validateSkill({
      site_id: site.id, version: 1, tier: 2,
      generated_by: { origin: 'discovery', model: this.d.smartModel, at: nowIso() },
      auth: { type: 'none' }, navigation: [], listing,
      detail: { open: 'when_needed' }, attachments: { enabled: site.attachments },
      drift_signatures: [{ type: 'min_items', value: 1, where: 'listing_first_page' }],
      notes: `tier 2 json: ${p.reason}`,
    });
  }

}

/** Shared by discovery and self-heal. */
export interface ProposalDiag { attempts: { item_selector: string; count: number; errors: string[] }[]; }

export async function proposeListing(
  llm: LlmProvider, snap: PageSnapshot, ctx: { runId: string; siteId: string; budget?: BudgetGuard; skillVersion?: number },
  purpose: 'discovery' | 'selfheal', preface: string, diag?: ProposalDiag,
): Promise<ListingProposalT | null> {
  const skeleton = htmlSkeleton(snap.html, 15_000, snap.finalUrl);
  const md = cleanHtml(snap.html, { baseUrl: snap.finalUrl, mode: 'listing', maxChars: 5_000 }).markdown;
  let user = `${preface}\nurl: ${snap.finalUrl}\n\nHTML skeleton (tag#id.class, repeated siblings collapsed):\n${skeleton}\n\nvisible content sample:\n${md}`;
  for (let round = 0; round < 2; round++) {
    const res = await llm.complete({
      tier: 'smart', purpose, schemaName: 'listing_proposal',
      system: LISTING_PROPOSAL_RULES, user, schema: ListingProposal,
    }, ctx);
    const listing = proposalToListing(res.data);
    const v = validateListingOnHtml(snap.html, snap.finalUrl, listing);
    diag?.attempts.push({ item_selector: res.data.item_selector, count: v.count, errors: v.errors });
    if (v.ok) return res.data;
    user += `\n\nYour previous proposal failed validation when executed:\n${JSON.stringify(res.data)}\nErrors:\n- ${v.errors.join('\n- ')}\nPropose corrected selectors.`;
  }
  return null;
}
