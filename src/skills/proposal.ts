import { z } from 'zod';
import type { FieldMapping, SkillFile } from './schema.js';

/**
 * Structured output the smart model returns when proposing an HTML listing recipe (discovery + self-heal).
 * Field mappings use "" / [] for "not available" instead of null: Anthropic structured outputs allow at most
 * 16 nullable/union parameters per schema, and 9 nullable mappings with 3 nullable members each were 36 of them.
 */
const MappingOut = z.object({
  selector: z.string(),
  attr: z.string(),
  formats: z.array(z.string()),
});

export const ListingProposal = z.object({
  item_selector: z.string(),
  sort: z.enum(['newest_first', 'deadline_asc', 'unknown']),
  pagination: z.object({
    type: z.enum(['next_button', 'url_param', 'load_more', 'scroll', 'none']),
    selector: z.string().nullable(),
    url_param_name: z.string().nullable(),
    url_param_start: z.number().nullable(),
  }),
  fields: z.object({
    project_name: MappingOut,
    related_url: MappingOut,
    location: MappingOut,
    deadline: MappingOut,
    published_date: MappingOut,
    sector: MappingOut,
    expertise: MappingOut,
    consultant_type: MappingOut,
    engagement_period_months: MappingOut,
  }),
  detail_open: z.enum(['never', 'when_needed', 'always']),
  content_selector: z.string().nullable(),
  landmark_selector: z.string().nullable(),
  landmark_text: z.string().nullable(),
  notes: z.string(),
});
export type ListingProposalT = z.infer<typeof ListingProposal>;

export const LISTING_PROPOSAL_RULES = `Propose CSS selectors (standard CSS only, no :contains, no XPath) for a listing of opportunities.
- item_selector: matches ONE element per opportunity (e.g. a table row or card), not headers.
- field selectors are RELATIVE to the item element; attr is "text", "href" or an attribute name; selector "" = not available in the listing (the LLM will fill it later).
- related_url must point to the opportunity's own page or document (attr "href").
- formats: luxon date formats for date fields as they appear (e.g. "dd MMM yyyy"), or [] when not a date field.
- sort: newest_first / deadline_asc only if the listing is clearly ordered; otherwise unknown.
- pagination: next_button (selector of the "next" link/button), url_param (query param name + start), load_more (button selector), scroll (more results load when scrolling to the bottom, no button), or none.
- landmark_selector: a stable element that identifies this listing page (e.g. the results table or container).
- landmark_text: a short stable heading text on the listing page, or null.`;

const DATE_FIELDS = new Set(['deadline', 'published_date']);

export function proposalToListing(p: ListingProposalT): SkillFile['listing'] {
  const fields: Record<string, FieldMapping> = {};
  for (const [k, m] of Object.entries(p.fields)) {
    if (!m || !m.selector) { fields[k] = { fallback: 'llm' }; continue; }
    const fm: FieldMapping = { selector: m.selector, attr: m.attr || (k === 'related_url' ? 'href' : 'text') };
    if (DATE_FIELDS.has(k)) { fm.parse = 'date'; if (m.formats?.length) fm.formats = m.formats; }
    if (k === 'engagement_period_months') fm.parse = 'months';
    if (!['project_name', 'related_url'].includes(k)) fm.fallback = 'llm';
    fields[k] = fm;
  }
  const pg = p.pagination;
  return {
    source: 'html',
    item_selector: p.item_selector,
    sort: p.sort,
    pagination: {
      type: pg.type,
      ...(pg.selector ? { selector: pg.selector } : {}),
      ...(pg.type === 'url_param' && pg.url_param_name ? { url_param: { name: pg.url_param_name, start: pg.url_param_start ?? 1, step: 1 } } : {}),
      max_pages: 10,
    },
    fields: fields as SkillFile['listing']['fields'],
  };
}
