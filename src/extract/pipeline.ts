import type { ExtractionContext } from '../config/context.js';
import type { ScraperConfig, Site } from '../config/schema.js';
import type { BudgetGuard } from '../core/budget.js';
import { AbortedError, BudgetExceededError, LlmGuardError, LlmTransportError, ReplayMissError, SchemaInvalidError } from '../core/errors.js';
import {
  emptyCounts, nowIso, type Counts, type ItemOutcome, type Project12, type ProjectFields, type ReviewReason,
} from '../core/types.js';
import type { Repository } from '../db/repository.js';
import type { LlmProvider } from '../llm/types.js';
import type { Logger } from '../log/logger.js';
import type { SkillFile } from '../skills/schema.js';
import type { Candidate } from '../skills/types.js';
import { dedupHash } from './dedup.js';
import { getItemCache, setItemCache } from './item-cache.js';
import {
  BATCH_SIZE, buildSystemPrompt, chunk, classifyBatch, trimItemText, type ExtractInput, type ItemOutT,
} from './llm-extract.js';
import { normalizeFields } from './normalize.js';
import { Prefilter } from './prefilter.js';
import { isHttpUrl } from './url.js';

export type Enricher = (c: Candidate, fields: Partial<ProjectFields>) => Promise<Partial<ProjectFields>>;

export interface PipelineDeps {
  repo: Repository;
  llm: LlmProvider;
  config: ScraperConfig;
  context: ExtractionContext;
  logger: Logger;
}

export interface PipelineInput {
  candidates: Candidate[];
  site: Site;
  skill?: SkillFile;
  runId: string;
  dryRun: boolean;
  budget?: BudgetGuard;
  today: string;
  enrich?: Enricher;
}

export interface ItemResult {
  url: string;
  outcome: ItemOutcome;
  reason?: string;
  row?: Project12;
}

export interface PipelineResult {
  counts: Counts;
  items: ItemResult[];
  rows: Project12[];                                  // included rows (stored or, in dry-run, would-be-stored)
  exclusions: { project_name: string | null; url: string; reason: string }[];
  llmCalls: number;
  /** Set when a budget error stopped processing part-way; everything before it was already saved. */
  budgetError?: BudgetExceededError;
}

interface Decision { url: string; include: boolean; reason: string; }

/** Validate mandatory fields (SPEC 11.4). */
export function validateMandatory(f: ProjectFields): string | null {
  if (!f.project_name || f.project_name.length < 5) return 'project_name missing or shorter than 5 chars';
  if (!f.related_url || !isHttpUrl(f.related_url)) return 'related_url missing or invalid';
  return null;
}

/** Deterministic fields win when present; LLM fills the rest. */
export function mergeFields(det: Partial<ProjectFields>, llm: ItemOutT['fields'] | null, url: string): Partial<ProjectFields> {
  const pick = <K extends keyof ProjectFields>(k: K): ProjectFields[K] | null => {
    const d = det[k];
    if (d !== null && d !== undefined && d !== '') return d as ProjectFields[K];
    return ((llm as Record<string, unknown> | null)?.[k] as ProjectFields[K]) ?? null;
  };
  return {
    project_name: pick('project_name'),
    location: pick('location'),
    sector: pick('sector'),
    expertise: pick('expertise'),
    consultant_type: pick('consultant_type'),
    engagement_period_months: pick('engagement_period_months'),
    published_date: pick('published_date'),
    deadline: pick('deadline'),
    related_url: det.related_url ?? url,
  };
}

export async function processCandidates(deps: PipelineDeps, input: PipelineInput): Promise<PipelineResult> {
  const { repo, llm, config, context, logger } = deps;
  const { site, runId, dryRun, budget, today, skill } = input;
  const counts = emptyCounts();
  const items: ItemResult[] = [];
  const rows: Project12[] = [];
  const exclusions: PipelineResult['exclusions'] = [];
  const prefilter = new Prefilter(config.prefilter);
  const prefilterDecisions: Decision[] = [];
  const toLlm: Candidate[] = [];
  let llmCalls = 0;
  const fragmentRouted = skill?.listing.fragment_routed;

  // dedupe candidates by url (load_more pagination can repeat items)
  const seenUrls = new Set<string>();
  const candidates = input.candidates.filter((c) => (seenUrls.has(c.url) ? false : (seenUrls.add(c.url), true)));
  counts.seen = candidates.length;

  const review = async (c: Candidate, reason: ReviewReason, detail: string, fields?: Partial<ProjectFields>) => {
    counts.review++;
    items.push({ url: c.url, outcome: 'review', reason: `${reason}: ${detail}` });
    if (!dryRun) await repo.addReview({ runId, siteId: site.id, url: c.url, reason, payload: { detail, fields: fields ?? c.fields } });
  };

  // 0) unchanged since last run → zero cost
  for (const c of candidates) {
    const cached = await getItemCache(repo, site.id, c.url);
    if (cached && cached.itemHash === c.itemHash) {
      if (cached.outcome === 'stored' && await repo.isKnown(site.id, cached.dedupHash)) {
        if (!dryRun) await repo.touchProject(cached.dedupHash, runId, c.url);
        counts.unchanged++;
        items.push({ url: c.url, outcome: 'unchanged', reason: 'cache' });
        continue;
      }
      if (cached.outcome === 'excluded') {
        counts.excluded++;
        items.push({ url: c.url, outcome: 'excluded', reason: 'cache:excluded' });
        continue;
      }
      if (cached.outcome === 'expired') {
        counts.expired++;
        items.push({ url: c.url, outcome: 'expired', reason: 'cache:expired' });
        continue;
      }
    }
    // deterministic deadline already in the past → drop before spending tokens
    if (c.fields.deadline && c.fields.deadline < today) {
      counts.expired++;
      items.push({ url: c.url, outcome: 'expired', reason: `deadline ${c.fields.deadline} < ${today}` });
      if (!dryRun && c.fields.project_name && c.fields.related_url) {
        const n = normalizeFields(c.fields, { fragmentRouted });
        if (n.project_name && n.related_url) {
          const h = dedupHash(site.id, n.project_name, n.related_url);
          await repo.expireProject(h);
          await setItemCache(repo, site.id, c.url, { itemHash: c.itemHash, outcome: 'expired', dedupHash: h });
        }
      }
      continue;
    }
    // 1) keyword pre-filter (zero tokens)
    const pf = prefilter.check(c.fields.project_name ?? null, c.listingText);
    if (pf.excluded) {
      counts.excluded++;
      const reason = `prefilter:${pf.keyword}`;
      items.push({ url: c.url, outcome: 'excluded', reason });
      exclusions.push({ project_name: c.fields.project_name ?? null, url: c.url, reason });
      prefilterDecisions.push({ url: c.url, include: false, reason });
      if (!dryRun) await setItemCache(repo, site.id, c.url, { itemHash: c.itemHash, outcome: 'excluded', dedupHash: '' });
      continue;
    }
    toLlm.push(c);
  }
  if (prefilterDecisions.length) {
    await repo.logLlmCall({
      runId, siteId: site.id, skillVersion: skill?.version, purpose: 'classify_extract', provider: 'prefilter',
      model: 'prefilter', inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, promptHash: null,
      decisions: prefilterDecisions,
    });
  }

  // 2) LLM classify + extract, batched
  const system = buildSystemPrompt(context.contextText);
  const batches = chunk(toLlm, BATCH_SIZE);
  let budgetError: BudgetExceededError | undefined;
  for (const batch of batches) {
    const inputs: ExtractInput[] = batch.map((c, i) => ({
      idx: i, url: c.url, known_fields: c.fields, text: trimItemText(c.listingText, c.detail?.markdown),
    }));
    let result: Awaited<ReturnType<typeof classifyBatch>>;
    try {
      llmCalls++;
      result = await classifyBatch(llm, system, today, inputs, { runId, siteId: site.id, skillVersion: skill?.version, budget });
    } catch (e) {
      if (e instanceof BudgetExceededError) { budgetError = e; break; }
      // Someone stopped the run mid-call: these items did not fail, so they are not sent to review.
      if (budget?.signal.aborted && budget.signal.reason instanceof AbortedError) throw budget.signal.reason;
      const reason: ReviewReason = e instanceof SchemaInvalidError ? 'schema_invalid' : 'parse_error';
      if (!(e instanceof SchemaInvalidError || e instanceof LlmTransportError || e instanceof LlmGuardError || e instanceof ReplayMissError)) throw e;
      logger.warn({ siteId: site.id, err: (e as Error).message }, 'llm batch failed; routing to review');
      for (const c of batch) await review(c, reason, (e as Error).message.slice(0, 300));
      continue;
    }
    const decisions: Decision[] = [];
    for (let i = 0; i < batch.length; i++) {
      const c = batch[i];
      const out = result.byIdx.get(i);
      if (!out) { await review(c, 'parse_error', 'item missing from LLM output'); continue; }
      decisions.push({ url: c.url, include: out.include, reason: out.reason });
      if (!out.include) {
        counts.excluded++;
        items.push({ url: c.url, outcome: 'excluded', reason: out.reason });
        exclusions.push({ project_name: c.fields.project_name ?? out.fields.project_name, url: c.url, reason: out.reason });
        if (!dryRun) await setItemCache(repo, site.id, c.url, { itemHash: c.itemHash, outcome: 'excluded', dedupHash: '' });
        continue;
      }
      if (out.confidence < 0.5) { await review(c, 'low_confidence', out.reason, mergeFields(c.fields, out.fields, c.url)); continue; }

      let merged = mergeFields(c.fields, out.fields, c.url);
      if (input.enrich) {
        try {
          const extra = await input.enrich(c, merged);
          for (const [k, v] of Object.entries(extra) as [keyof ProjectFields, never][]) {
            if ((merged[k] === null || merged[k] === undefined) && v !== null && v !== undefined) merged = { ...merged, [k]: v };
          }
        } catch (e) {
          if (e instanceof BudgetExceededError && e.kind === 'tokens') { budgetError = e; }
          logger.warn({ siteId: site.id, url: c.url, err: (e as Error).message }, 'pdf enrichment skipped');
        }
      }
      const norm = normalizeFields(merged, { fragmentRouted });
      for (const k of ['deadline', 'published_date'] as const) {
        if (merged[k] && !norm[k]) logger.warn({ siteId: site.id, url: c.url, field: k, value: merged[k] }, 'invalid date set to null');
      }
      const invalid = validateMandatory(norm);
      if (invalid) { await review(c, 'missing_mandatory', invalid, norm); continue; }
      const hash = dedupHash(site.id, norm.project_name!, norm.related_url!);

      // 3) expiry filter
      if (norm.deadline && norm.deadline < today) {
        counts.expired++;
        items.push({ url: c.url, outcome: 'expired', reason: `deadline ${norm.deadline} < ${today}` });
        if (!dryRun) {
          await repo.expireProject(hash);
          await setItemCache(repo, site.id, c.url, { itemHash: c.itemHash, outcome: 'expired', dedupHash: hash });
        }
        continue;
      }

      // 4) dedup + store
      const record = { ...norm, project_name: norm.project_name!, related_url: norm.related_url!, dedup_hash: hash };
      let outcome: 'new' | 'updated' | 'unchanged';
      if (dryRun) {
        outcome = await repo.isKnown(site.id, hash) ? 'unchanged' : 'new';
      } else {
        outcome = await repo.upsertProject(record, { runId, siteId: site.id });
        await setItemCache(repo, site.id, c.url, { itemHash: c.itemHash, outcome: 'stored', dedupHash: hash });
        if (c.detailUrl && c.detail) await repo.setPageHash(site.id, c.detailUrl, c.detail.contentHash);
      }
      counts[outcome]++;
      const row: Project12 = {
        id: null, dedup_hash: hash, project_name: record.project_name, location: record.location, sector: record.sector,
        expertise: record.expertise, consultant_type: record.consultant_type,
        engagement_period_months: record.engagement_period_months, published_date: record.published_date,
        deadline: record.deadline, related_url: record.related_url, scraped_at: nowIso(),
      };
      rows.push(row);
      items.push({ url: c.url, outcome, row });
    }
    if (result.logId) await repo.setLogDecisions(result.logId, decisions);
    if (budgetError) break;
  }
  return { counts, items, rows, exclusions, llmCalls, budgetError };
}
