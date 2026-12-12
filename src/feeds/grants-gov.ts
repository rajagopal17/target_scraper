/**
 * grants.gov CSV feed (site kind `csv_feed`, see DESIGN.md D14).
 *
 * Opens the Search Grants page, clicks "Export results as .csv", keeps the file under
 * `<dataDir>/<site_id>/grants-search-YYYYMMDDHHMM.csv`, and imports the rows deterministically
 * (no LLM): NGO-eligibility filter → keyword prefilter → expiry filter → mandatory check → dedup upsert.
 */
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DateTime } from 'luxon';
import type { DownloadedFile, SiteSession } from '../browser/types.js';
import type { ScraperConfig, Site } from '../config/schema.js';
import { DriftError, NavigationError, ScraperError } from '../core/errors.js';
import { emptyCounts, type Counts, type ProjectFields } from '../core/types.js';
import type { Repository } from '../db/repository.js';
import { dedupHash } from '../extract/dedup.js';
import { normalizeFields } from '../extract/normalize.js';
import { validateMandatory } from '../extract/pipeline.js';
import { Prefilter } from '../extract/prefilter.js';
import type { Logger } from '../log/logger.js';

export const EXPORT_BUTTON = 'text=Export results as .csv';
export const MAX_CSV_BYTES = 20 * 1024 * 1024;
export const RETENTION_DAYS = 10;
const FILE_RE = /^grants-search-(\d{8})(\d{4})?\.csv$/;

/** CSV columns the mapping depends on; any of them missing = drift (nothing is written). */
export const REQUIRED_COLUMNS = [
  'opportunity_title', 'url', 'post_date', 'forecasted_post_date', 'close_date', 'forecasted_close_date',
  'funding_categories', 'opportunity_assistance_listings', 'applicant_types',
] as const;

/** applicant_types values that mean an NGO can apply. */
const NGO_ELIGIBLE = new Set([
  'nonprofits_non_higher_education_with_501c3', 'nonprofits_non_higher_education_without_501c3', 'unrestricted',
]);

/** grants.gov funding category labels; unknown codes fall back to "Snake case" → "Snake case". */
const CATEGORY_LABELS: Record<string, string> = {
  affordable_care_act: 'Affordable Care Act', agriculture: 'Agriculture', arts: 'Arts',
  business_and_commerce: 'Business and Commerce', community_development: 'Community Development',
  consumer_protection: 'Consumer Protection', disaster_prevention_and_relief: 'Disaster Prevention and Relief',
  education: 'Education', employment_labor_and_training: 'Employment, Labor and Training', energy: 'Energy',
  environment: 'Environment', food_and_nutrition: 'Food and Nutrition', health: 'Health', housing: 'Housing',
  humanities: 'Humanities', income_security_and_social_services: 'Income Security and Social Services',
  information_and_statistics: 'Information and Statistics',
  infrastructure_investment_and_jobs_act: 'Infrastructure Investment and Jobs Act',
  law_justice_and_legal_services: 'Law, Justice and Legal Services', natural_resources: 'Natural Resources',
  opportunity_zone_benefits: 'Opportunity Zone Benefits', other: 'Other', recovery_act: 'Recovery Act',
  regional_development: 'Regional Development',
  science_technology_and_other_research_and_development: 'Science and Technology and other Research and Development',
  transportation: 'Transportation',
};

export type CsvRow = Record<string, string>;

/** RFC 4180 parser (quoted fields, "" escapes, embedded newlines, optional BOM). First row = header. */
export function parseCsv(text: string): { header: string[]; rows: CsvRow[] } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let rec: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { rec.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      rec.push(field); field = '';
      records.push(rec); rec = [];
    } else field += ch;
  }
  if (field !== '' || rec.length) { rec.push(field); records.push(rec); }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0] === ''));
  const header = (nonEmpty.shift() ?? []).map((h) => h.trim());
  const rows = nonEmpty.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
  return { header, rows };
}

const list = (s: string | undefined) => (s ?? '').split(';').map((x) => x.trim()).filter(Boolean);
const humanize = (code: string) => CATEGORY_LABELS[code] ?? (code.charAt(0).toUpperCase() + code.slice(1).replace(/_/g, ' '));

export const isNgoEligible = (row: CsvRow): boolean => list(row.applicant_types).some((t) => NGO_ELIGIBLE.has(t));

/** CSV row → contract fields (agreed mapping, DESIGN.md D14). */
export function mapRow(row: CsvRow): Partial<ProjectFields> {
  const sector = list(row.funding_categories).map(humanize).join('; ');
  const expertise = list(row.opportunity_assistance_listings)
    .map((x) => x.split('|').slice(1).join('|').trim()).filter(Boolean).join('; ');
  return {
    project_name: row.opportunity_title?.trim() || null,
    related_url: row.url?.trim() || null,
    published_date: row.post_date || row.forecasted_post_date || null,
    deadline: row.close_date || row.forecasted_close_date || null,
    location: 'United States',
    sector: sector || null,
    expertise: expertise || null,
    consultant_type: 'ngo',
    engagement_period_months: null,
  };
}

// ---------- files: same-day guard + retention ----------

const stampDate = (name: string): string | null => {
  const m = FILE_RE.exec(name);
  return m ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}` : null;
};

const listFeedFiles = (dir: string): string[] => {
  try { return readdirSync(dir).filter((f) => FILE_RE.test(f)).sort(); } catch { return []; }
};

/** Name of an already-saved file stamped with `today` (YYYY-MM-DD), if any. */
export function sameDayFile(dir: string, today: string): string | null {
  return listFeedFiles(dir).find((f) => stampDate(f) === today) ?? null;
}

/** Deletes feed files whose stamp date is older than `days` days before `today`. Returns deleted names. */
export function pruneOldFiles(dir: string, today: string, days = RETENTION_DAYS): string[] {
  const cutoff = DateTime.fromISO(today).minus({ days }).toISODate()!;
  const removed: string[] = [];
  for (const f of listFeedFiles(dir)) {
    const d = stampDate(f);
    if (d && d < cutoff) { unlinkSync(path.join(dir, f)); removed.push(f); }
  }
  return removed;
}

// ---------- run ----------

export interface FeedDeps { repo: Repository; config: ScraperConfig; logger: Logger; }
export interface FeedInput {
  site: Site; runId: string; today: string; dryRun: boolean; dataDir: string;
  /** Opens the browser session; called only after the same-day guard passes. */
  openSession: () => Promise<SiteSession>;
  now?: () => Date;
}
export interface FeedResult { status: 'ok' | 'skipped'; counts: Counts; file?: string; message?: string; }

export async function runGrantsGovFeed(deps: FeedDeps, input: FeedInput): Promise<FeedResult> {
  const { repo, config, logger } = deps;
  const { site, runId, today, dryRun } = input;
  const dir = path.join(input.dataDir, site.id);
  const counts = emptyCounts();

  if (!dryRun) {
    const pruned = pruneOldFiles(dir, today);
    if (pruned.length) logger.info({ siteId: site.id, pruned }, `removed ${pruned.length} CSV file(s) older than ${RETENTION_DAYS} days`);
    const existing = sameDayFile(dir, today);
    if (existing) {
      const message = `grants.gov CSV for ${today} already exists (${existing}); skipping`;
      logger.info({ siteId: site.id, file: existing }, message);
      return { status: 'skipped', counts, file: existing, message };
    }
  }

  // download
  const session = await input.openSession();
  const ready = await session.goto(site.entryUrl, 'listing').then(() => session.waitFor(EXPORT_BUTTON, 60_000));
  if (!ready) throw new DriftError('navigation', 'grants.gov export button missing or changed');
  let file: DownloadedFile;
  try {
    file = await session.clickDownload(EXPORT_BUTTON, MAX_CSV_BYTES, 60_000);
  } catch (e) {
    if (e instanceof ScraperError && e.code === 'DOWNLOAD_TOO_LARGE') throw e;
    if (e instanceof NavigationError || /timeout|download/i.test((e as Error).message)) {
      throw new DriftError('navigation', `grants.gov export button missing or changed: ${(e as Error).message}`);
    }
    throw e;
  }

  // validate
  const { header, rows } = parseCsv(file.data.toString('utf8'));
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) throw new DriftError('selector', `grants.gov CSV is missing column(s): ${missing.join(', ')}`);
  if (!rows.length) throw new ScraperError(`grants.gov CSV has 0 data rows (${file.data.length} bytes)`, 'FEED_EMPTY');

  // keep the file (named by run time in the configured zone, so the same-day guard matches the run date)
  let saved: string | undefined;
  if (!dryRun) {
    const stamp = DateTime.fromJSDate(input.now?.() ?? new Date()).setZone(config.timezone).toFormat('yyyyMMddHHmm');
    saved = `grants-search-${today.replace(/-/g, '')}${stamp.slice(8)}.csv`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, saved), file.data);
    logger.info({ siteId: site.id, file: saved, downloadedAs: file.filename, rows: rows.length }, 'grants.gov CSV saved');
  }

  // import
  const prefilter = new Prefilter(config.prefilter);
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.url || row.opportunity_title;
    if (seen.has(key)) continue;
    seen.add(key);
    counts.seen++;
    if (!isNgoEligible(row)) { counts.excluded++; continue; }
    const fields = normalizeFields(mapRow(row));
    if (prefilter.check(fields.project_name, fields.sector ?? '').excluded) { counts.excluded++; continue; }
    const invalid = validateMandatory(fields);
    if (invalid) {
      counts.review++;
      if (!dryRun) await repo.addReview({ runId, siteId: site.id, url: fields.related_url, reason: 'missing_mandatory', payload: { detail: invalid, fields } });
      continue;
    }
    const hash = dedupHash(site.id, fields.project_name!, fields.related_url!);
    if (fields.deadline && fields.deadline < today) {
      counts.expired++;
      if (!dryRun) await repo.expireProject(hash);
      continue;
    }
    const record = { ...fields, project_name: fields.project_name!, related_url: fields.related_url!, dedup_hash: hash };
    const outcome = dryRun
      ? (await repo.isKnown(site.id, hash) ? 'unchanged' : 'new')
      : await repo.upsertProject(record, { runId, siteId: site.id });
    counts[outcome]++;
  }
  logger.info({ siteId: site.id, counts }, 'grants.gov CSV imported');
  return { status: 'ok', counts, file: saved };
}
