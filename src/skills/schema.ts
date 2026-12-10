import yaml from 'js-yaml';
import { z } from 'zod';
import { BudgetOverridesSchema } from '../config/schema.js';
import { ValidationError } from '../core/errors.js';

const StepSchema = z.object({
  action: z.enum(['goto', 'click', 'fill', 'wait_for', 'press', 'select']),
  url: z.string().optional(),
  selector: z.string().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  optional: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
}).strict().superRefine((s, ctx) => {
  if (s.action === 'goto' && !s.url) ctx.addIssue({ code: 'custom', message: 'goto needs url' });
  if (s.action !== 'goto' && !s.selector) ctx.addIssue({ code: 'custom', message: `${s.action} needs selector` });
  if (s.action === 'fill' && s.value === undefined) ctx.addIssue({ code: 'custom', message: 'fill needs value' });
});
export type SkillStep = z.infer<typeof StepSchema>;

export const FieldMappingSchema = z.object({
  selector: z.string().optional(),       // relative to the item (html/rss); omitted → the item itself
  json_path: z.string().optional(),      // relative to the item (json)
  attr: z.string().optional(),           // text | href | html | <attribute name>
  parse: z.enum(['date', 'number', 'months', 'text']).optional(),
  formats: z.array(z.string()).optional(),
  regex: z.string().optional(),          // capture group 1
  const: z.string().optional(),
  fallback: z.literal('llm').optional(),
}).strict();
export type FieldMapping = z.infer<typeof FieldMappingSchema>;

const FIELD_NAMES = ['project_name', 'related_url', 'location', 'sector', 'expertise', 'consultant_type',
  'engagement_period_months', 'published_date', 'deadline'] as const;

const DriftSignatureSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('selector_present'), selector: z.string(), where: z.enum(['listing', 'listing_first_page']).default('listing') }),
  z.object({ type: z.literal('min_items'), value: z.number().int().nonnegative(), where: z.enum(['listing', 'listing_first_page']).default('listing_first_page') }),
  z.object({ type: z.literal('text_present'), text: z.string(), where: z.enum(['listing', 'listing_first_page']).default('listing') }),
]);
export type DriftSignature = z.infer<typeof DriftSignatureSchema>;

export const SkillFileSchema = z.object({
  site_id: z.string(),
  version: z.number().int().positive(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  generated_by: z.object({ origin: z.enum(['discovery', 'selfheal', 'manual']), model: z.string(), at: z.string() }),
  auth: z.object({
    type: z.enum(['none', 'form']),
    login_url: z.string().optional(),
    steps: z.array(StepSchema).optional(),
    success_check: z.object({ selector: z.string() }).optional(),
  }).superRefine((a, ctx) => {
    if (a.type === 'form' && (!a.login_url || !a.steps?.length || !a.success_check)) {
      ctx.addIssue({ code: 'custom', message: 'form auth needs login_url, steps and success_check' });
    }
  }),
  navigation: z.array(StepSchema).default([]),
  listing: z.object({
    source: z.enum(['html', 'json', 'rss']),
    url: z.string().optional(),            // json/rss endpoint (may contain {{page}}); html uses navigation result
    item_selector: z.string().optional(),
    json_path: z.string().optional(),
    sort: z.enum(['newest_first', 'deadline_asc', 'unknown']).default('unknown'),
    pagination: z.object({
      /** scroll = infinite scroll: scroll to the bottom and re-read the (growing) list until nothing new appears. */
      type: z.enum(['next_button', 'url_param', 'load_more', 'scroll', 'json_offset', 'none']),
      selector: z.string().optional(),
      url_param: z.object({ name: z.string(), start: z.number().int().default(1), step: z.number().int().default(1) }).optional(),
      json_offset: z.object({ param: z.string(), size: z.number().int().positive().optional() }).optional(),
      max_pages: z.number().int().positive().default(10),
    }),
    fields: z.object(Object.fromEntries(FIELD_NAMES.map((f) => [f, FieldMappingSchema.optional()])) as
      Record<(typeof FIELD_NAMES)[number], z.ZodOptional<typeof FieldMappingSchema>>),
    fragment_routed: z.boolean().optional(),
  }).superRefine((l, ctx) => {
    if (l.source === 'html' && !l.item_selector) ctx.addIssue({ code: 'custom', message: 'html listing needs item_selector' });
    if (l.source === 'json' && (!l.json_path || !l.url)) ctx.addIssue({ code: 'custom', message: 'json listing needs url and json_path' });
    if (l.source === 'rss' && !l.url) ctx.addIssue({ code: 'custom', message: 'rss listing needs url' });
  }),
  detail: z.object({
    open: z.enum(['never', 'when_needed', 'always']).default('when_needed'),
    content_selector: z.string().optional(),
  }).default({ open: 'when_needed' }),
  attachments: z.object({ enabled: z.boolean().default(false), link_selector: z.string().optional() }).default({ enabled: false }),
  budget: BudgetOverridesSchema.optional(),
  drift_signatures: z.array(DriftSignatureSchema).default([]),
  notes: z.string().optional(),
});
export type SkillFile = z.infer<typeof SkillFileSchema>;

const ALLOWED_PLACEHOLDER = /^\{\{\s*(cred\.username|cred\.password|cred\.extra\.[a-z0-9_]+|today|page)\s*\}\}$/;

/** Validate a parsed skill object; checks placeholders and (optionally) that no credential literal is present. */
export function validateSkill(obj: unknown, opts: { credentialValues?: string[] } = {}): SkillFile {
  const r = SkillFileSchema.safeParse(obj);
  if (!r.success) {
    throw new ValidationError(`invalid skill file: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const text = JSON.stringify(r.data);
  for (const m of text.matchAll(/\{\{[^}]*\}\}/g)) {
    if (!ALLOWED_PLACEHOLDER.test(m[0])) throw new ValidationError(`invalid skill file: unknown placeholder ${m[0]}`);
  }
  for (const v of opts.credentialValues ?? []) {
    if (v && v.length >= 3 && text.includes(v)) throw new ValidationError('invalid skill file: contains a credential literal');
  }
  return r.data;
}

export function parseSkillYaml(text: string, opts: { credentialValues?: string[] } = {}): SkillFile {
  let obj: unknown;
  try {
    obj = yaml.load(text);
  } catch (e) {
    throw new ValidationError(`invalid skill YAML: ${(e as Error).message}`);
  }
  return validateSkill(obj, opts);
}

export function dumpSkillYaml(skill: SkillFile): string {
  return yaml.dump(skill, { lineWidth: 120, noRefs: true, sortKeys: false });
}

/** Substitute {{today}} / {{page}} / {{cred.*}}. Credentials are only substituted for Playwright fill(). */
export function renderTemplate(s: string, vars: { today?: string; page?: number; cred?: { username: string; password: string; extra?: Record<string, string> } }): string {
  return s.replace(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi, (_m, key: string) => {
    if (key === 'today') return vars.today ?? '';
    if (key === 'page') return String(vars.page ?? 1);
    if (key === 'cred.username') return vars.cred?.username ?? '';
    if (key === 'cred.password') return vars.cred?.password ?? '';
    if (key.startsWith('cred.extra.')) return vars.cred?.extra?.[key.slice('cred.extra.'.length)] ?? '';
    return '';
  });
}
