import { parseDurationMonths } from '../../src/extract/normalize.js';

/**
 * Deterministic stand-in for the model (zero tokens, zero network). It reads the prompt like the real model would
 * and answers with heuristics, so integration tests exercise the full pipeline offline.
 */
export function classifyFromPrompt(user: string): unknown {
  const json = user.slice(user.indexOf('items:') + 'items:'.length);
  const items = JSON.parse(json) as { idx: number; url: string; known_fields: Record<string, unknown>; text: string }[];
  return {
    items: items.map((it) => {
      const t = it.text;
      const capital = /construction|civil works|installation|machinery/i.test(t);
      const sector = /gender|women/i.test(t) ? 'Gender' : /health/i.test(t) ? 'Health' : /education/i.test(t) ? 'Education'
        : /climate/i.test(t) ? 'Climate' : /water/i.test(t) ? 'Water' : null;
      const expertise = /Expertise:\s*([^\n]+)/.exec(t)?.[1]?.trim() ?? null;
      const duration = /Duration:\s*([^\n]+)/.exec(t)?.[1]?.trim();
      const published = /Published:\s*(\d{2} \w{3} \d{4})/.exec(t)?.[1];
      const location = /India/.test(t) ? 'India' : /Kenya/.test(t) ? 'Kenya' : /Fiji/.test(t) ? 'Fiji' : null;
      return {
        idx: it.idx,
        include: !capital,
        reason: capital ? 'capital-intensive works' : 'consulting / programme implementation',
        confidence: /low confidence/i.test(t) ? 0.3 : 0.9,
        fields: {
          project_name: null, location, sector, expertise,
          consultant_type: /civil society|women's organizations/i.test(t) ? 'ngo' : null,
          engagement_period_months: duration ? parseDurationMonths(duration) : null,
          published_date: published ? new Date(`${published} UTC`).toISOString().slice(0, 10) : null,
          deadline: null,
        },
      };
    }),
  };
}

export function pdfFromPrompt(user: string): unknown {
  return {
    expertise: /gender/i.test(user) ? 'gender, programme management' : 'programme management',
    consultant_type: 'ngo',
    engagement_period_months: /12 months/.test(user) ? 12 : null,
    deadline: /15 January 2027/.test(user) ? '2027-01-15' : null,
  };
}

export function scriptedResponder(req: { schemaName: string; user: string }): unknown {
  if (req.schemaName === 'batch_extract') return classifyFromPrompt(req.user);
  if (req.schemaName === 'pdf_enrich') return pdfFromPrompt(req.user);
  throw new Error(`no scripted response for ${req.schemaName}`);
}
