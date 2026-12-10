import { z } from 'zod';
import type { ProjectFields } from '../core/types.js';
import type { LlmCallContext, LlmProvider } from '../llm/types.js';

export const ItemOut = z.object({
  idx: z.number().int(),
  include: z.boolean(),
  reason: z.string().max(200),
  confidence: z.number().min(0).max(1),
  fields: z.object({
    project_name: z.string().nullable(),
    location: z.string().nullable(),
    sector: z.string().nullable(),
    expertise: z.string().nullable(),
    consultant_type: z.enum(['individual', 'firm', 'ngo', 'either']).nullable(),
    engagement_period_months: z.number().nullable(),
    published_date: z.string().nullable(),
    deadline: z.string().nullable(),
  }),
});
export type ItemOutT = z.infer<typeof ItemOut>;
export const BatchOut = z.object({ items: z.array(ItemOut) });

export const BATCH_SIZE = 10;
export const ITEM_MAX_CHARS = 2500;

const COLUMN_DEFS = `Columns to extract (use null when the information is absent — never invent values):
- project_name: the title of the opportunity/notice.
- location: "Country[, State/Province]" where the work takes place.
- sector: short label, e.g. "Health", "Gender", "Education", "Agriculture", "Governance", "Energy", "Transport".
- expertise: comma-separated key expertise required.
- consultant_type: one of individual | firm | ngo | either.
- engagement_period_months: duration in months as a number ("6 weeks" → 1.5, "120 working days" → 6 at 20 working days/month).
- published_date: YYYY-MM-DD.
- deadline: submission deadline, YYYY-MM-DD.`;

const RULES = `Rules:
1. Decide include=true/false for each item against the extraction context.
2. include=false ONLY for capital-intensive work: construction, renovation or civil works of any kind, heavy machinery, and equipment supply or installation. Everything else that is not capital-intensive is included (e.g. services, studies, software/subscriptions, logistics); a study or supervision that merely mentions buildings or infrastructure is still included unless the work itself is building or installing.
3. include=true for consulting, research, evaluation, assessment, training, technical assistance, capacity building, monitoring, and grants/calls for proposals for programme implementation.
4. known_fields came from deterministic page parsing and are authoritative unless clearly wrong.
5. Interpret dates relative to the page's locale; output ISO dates (YYYY-MM-DD). Do not guess years that are not stated or implied.
6. reason: one short sentence (max 200 chars) explaining the include decision.
7. confidence: 0..1 for the include decision and extracted fields.
8. Return exactly one output item per input item, with the same idx.`;

/** Static, cacheable system prompt: role + context + column definitions + rules. */
export function buildSystemPrompt(contextText: string): string {
  return `You classify and extract procurement/funding opportunities for an NGO that bids on non-capital-intensive work.

Extraction context (what to keep):
"""
${contextText}
"""

${COLUMN_DEFS}

${RULES}`;
}

export interface ExtractInput {
  idx: number;
  url: string;
  known_fields: Partial<ProjectFields>;
  text: string;
}

export function trimItemText(listingText: string, detailMarkdown?: string): string {
  let t = listingText.trim();
  if (detailMarkdown) t += `\n\n--- detail page ---\n${detailMarkdown.trim()}`;
  return t.length > ITEM_MAX_CHARS ? t.slice(0, ITEM_MAX_CHARS) : t;
}

export function buildUserPrompt(today: string, items: ExtractInput[]): string {
  const clean = items.map((i) => ({
    idx: i.idx,
    url: i.url,
    known_fields: Object.fromEntries(Object.entries(i.known_fields).filter(([, v]) => v !== null && v !== undefined && v !== '')),
    text: i.text,
  }));
  return `today: ${today}\nitems:\n${JSON.stringify(clean, null, 1)}`;
}

export interface BatchResult {
  byIdx: Map<number, ItemOutT>;
  logId: number | null;
  tokens: number;
}

/** One cheap-tier call per batch of ≤10 items. */
export async function classifyBatch(
  llm: LlmProvider, systemPrompt: string, today: string, items: ExtractInput[], ctx: LlmCallContext,
): Promise<BatchResult> {
  const res = await llm.complete({
    tier: 'cheap', purpose: 'classify_extract', system: systemPrompt, user: buildUserPrompt(today, items),
    schema: BatchOut, schemaName: 'batch_extract',
  }, ctx);
  const byIdx = new Map<number, ItemOutT>();
  for (const it of res.data.items) byIdx.set(it.idx, it);
  return { byIdx, logId: res.logId, tokens: res.usage.input + res.usage.output };
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
