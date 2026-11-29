import { PDFParse } from 'pdf-parse';
import { z } from 'zod';
import type { ScraperConfig, Site } from '../config/schema.js';
import type { BudgetGuard } from '../core/budget.js';
import type { ProjectFields } from '../core/types.js';
import type { SiteSession } from '../browser/types.js';
import { parseHtml, collapse, safeQueryAll } from '../extract/dom.js';
import { absolutize } from '../extract/url.js';
import type { LlmCallContext, LlmProvider } from '../llm/types.js';
import type { Logger } from '../log/logger.js';
import type { SkillFile } from '../skills/schema.js';
import type { Candidate } from '../skills/types.js';

export const PDF_MAX_BYTES = 10 * 1024 * 1024;
export const MIN_TEXT_CHARS = 200;

const BaseOut = z.object({
  expertise: z.string().nullable(),
  consultant_type: z.enum(['individual', 'firm', 'ngo', 'either']).nullable(),
  engagement_period_months: z.number().nullable(),
});
const WithDeadline = BaseOut.extend({ deadline: z.string().nullable() });

/** "(?i)(a|b)" → /(a|b)/i (JS has no inline flags). */
export function compilePattern(p: string): RegExp {
  const ci = p.startsWith('(?i)');
  return new RegExp(ci ? p.slice(4) : p, ci ? 'i' : '');
}

export function needsEnrichment(fields: Partial<ProjectFields>, siteId: string): boolean {
  const base = fields.expertise == null || fields.consultant_type == null || fields.engagement_period_months == null;
  return base || (siteId === 'unwomen_pi' && fields.deadline == null);
}

/** Attachment links on the detail page (or the item URL itself if it is a PDF) matching pdf.namePattern. */
export function findAttachmentLinks(c: Candidate, skill: SkillFile | undefined, namePattern: RegExp): string[] {
  const out: string[] = [];
  if (/\.pdf($|\?)/i.test(c.url)) out.push(c.url);
  if (c.detailHtml) {
    const base = c.detailUrl ?? c.url;
    const doc = parseHtml(c.detailHtml, base);
    const sel = skill?.attachments.link_selector ?? "a[href$='.pdf'], a[href*='.pdf?']";
    for (const a of safeQueryAll(doc, sel)) {
      const href = absolutize(a.getAttribute('href'), base);
      if (!href) continue;
      const label = `${collapse(a.textContent)} ${decodeURIComponent(href.split('/').pop() ?? '')}`;
      if (namePattern.test(label) && !out.includes(href)) out.push(href);
    }
  }
  return out;
}

export async function extractPdfText(buf: Buffer, maxPages: number): Promise<string> {
  // Copy into an unpooled array: small Buffers share Node's pool and pdf.js reads the underlying ArrayBuffer.
  const own = new Uint8Array(buf.length);
  own.set(buf);
  const parser = new PDFParse({ data: own });
  try {
    const r = await parser.getText({ first: maxPages });
    return r.text
      .replace(/^-- \d+ of \d+ --$/gm, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

export interface EnrichDeps {
  config: ScraperConfig;
  llm: LlmProvider;
  logger: Logger;
}

/**
 * F12: for included items on attachment-enabled sites, read ≤1 matching PDF (first N pages, in memory, no OCR)
 * and fill only null fields. Returns the fields to merge (only previously-null keys).
 */
export async function enrichFromPdf(
  deps: EnrichDeps, site: Site, skill: SkillFile | undefined, session: SiteSession, budget: BudgetGuard | undefined,
  c: Candidate, fields: Partial<ProjectFields>, ctx: LlmCallContext,
): Promise<Partial<ProjectFields>> {
  if (!site.attachments || !needsEnrichment(fields, site.id)) return {};
  const { pdf } = deps.config;
  const links = findAttachmentLinks(c, skill, compilePattern(pdf.namePattern)).slice(0, pdf.maxPerProject);
  if (!links.length) return {};
  budget?.consume('detailPage');
  const buf = await session.download(links[0], PDF_MAX_BYTES);
  const text = await extractPdfText(buf, pdf.maxPages);
  if (text.length < MIN_TEXT_CHARS) {
    deps.logger.info({ siteId: site.id, url: links[0], chars: text.length }, 'pdf text too short (likely scanned); skipping');
    return {};
  }
  const withDeadline = site.id === 'unwomen_pi';
  const schema = withDeadline ? WithDeadline : BaseOut;
  const res = await deps.llm.complete({
    tier: 'cheap', purpose: 'pdf_enrich',
    system: `Extract fields from a procurement/call-for-proposal document. Use null when absent; never invent.
- expertise: comma-separated key expertise required
- consultant_type: individual | firm | ngo | either
- engagement_period_months: duration in months ("6 weeks" → 1.5, "120 working days" → 6)${withDeadline ? '\n- deadline: submission deadline as YYYY-MM-DD' : ''}`,
    user: `title: ${fields.project_name ?? ''}\n\ndocument text:\n${text.slice(0, pdf.maxChars)}`,
    schema: schema as unknown as z.ZodType<z.infer<typeof WithDeadline>>, schemaName: 'pdf_enrich',
  }, ctx);
  const out: Partial<ProjectFields> = {};
  for (const [k, v] of Object.entries(res.data) as [keyof ProjectFields, never][]) {
    if (v !== null && v !== undefined && (fields[k] === null || fields[k] === undefined)) out[k] = v;
  }
  return out;
}
