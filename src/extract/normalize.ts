import { DateTime } from 'luxon';
import type { ConsultantType, ProjectFields } from '../core/types.js';
import { canonicalCountry } from './countries.js';
import { canonicalUrl, isHttpUrl } from './url.js';

export const ZONE = 'Asia/Kolkata';

export function todayInZone(zone = ZONE, now: Date = new Date()): string {
  return DateTime.fromJSDate(now).setZone(zone).toISODate()!;
}

export const normText = (s: string | null | undefined): string | null => {
  if (s === null || s === undefined) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t ? t : null;
};

/** Title-case country names (ISO list); unmatched parts are kept as-is. "india, maharashtra" → "India, maharashtra". */
export function normalizeLocation(s: string | null | undefined): string | null {
  const t = normText(s);
  if (!t) return null;
  const parts = t.split(/\s*[,;/]\s*/).filter(Boolean);
  return parts.map((p) => canonicalCountry(p) ?? p).join(', ');
}

const DEFAULT_FORMATS = [
  'yyyy-MM-dd', 'dd MMM yyyy', 'd MMM yyyy', 'dd MMMM yyyy', 'd MMMM yyyy', 'MMM d, yyyy', 'MMMM d, yyyy',
  'MMM d yyyy', 'MMMM d yyyy', 'dd-MMM-yyyy', 'd-MMM-yyyy', 'dd/MM/yyyy', 'd/M/yyyy', 'dd-MM-yyyy', 'dd.MM.yyyy',
  'yyyy/MM/dd', 'dd MMM yy', 'MMM dd, yyyy', 'EEEE, MMMM d, yyyy', 'EEE, d MMM yyyy', 'd MMM, yyyy', 'dd MMM, yyyy',
];

const TIME_SUFFIXES = ['', ' HH:mm', ' H:mm', ', HH:mm', ' hh:mm a', ' h:mm a', ', h:mm a', ' HH:mm:ss'];

const ZONE_ABBR: Record<string, string> = {
  gmt: 'UTC', utc: 'UTC', est: 'America/New_York', edt: 'America/New_York', 'new york': 'America/New_York',
  cet: 'Europe/Paris', cest: 'Europe/Paris', ist: 'Asia/Kolkata', pht: 'Asia/Manila', manila: 'Asia/Manila',
  eat: 'Africa/Nairobi', bst: 'Europe/London', pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles',
};

function cleanDateInput(s: string): string {
  return s
    .replace(/(\d+)(st|nd|rd|th)\b/gi, '$1')
    .replace(/\b(Sept)\b/gi, 'Sep')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a date in many formats → YYYY-MM-DD. Date-times carrying a zone/offset are converted to Asia/Kolkata
 * before taking the date. Returns null when nothing parses.
 */
export function parseDate(input: string | null | undefined, extraFormats: string[] = [], zone = ZONE): string | null {
  if (input === null || input === undefined) return null;
  const raw = cleanDateInput(String(input));
  if (!raw) return null;

  const iso = DateTime.fromISO(raw, { setZone: true });
  if (iso.isValid) {
    const hasTime = /T\d|\s\d{1,2}:\d{2}/.test(raw);
    const hasOffset = /([+-]\d{2}:?\d{2}|Z)$/.test(raw);
    return (hasTime && hasOffset ? iso.setZone(zone) : iso).toISODate();
  }
  const rfc = DateTime.fromRFC2822(raw, { setZone: true });
  if (rfc.isValid) return rfc.setZone(zone).toISODate();

  // detect a trailing zone name like "GMT", "(New York time)", "EST"
  let srcZone: string | null = null;
  let body = raw;
  const zm = /\b(gmt|utc|est|edt|cet|cest|ist|pht|eat|bst|pst|pdt|new york|manila)\b(\s*time)?\s*([+-]\d{1,2}(:?\d{2})?)?/i.exec(raw);
  if (zm) {
    srcZone = ZONE_ABBR[zm[1].toLowerCase()];
    if (zm[3]) srcZone = `UTC${zm[3].length <= 3 ? `${zm[3]}` : zm[3]}`;
    body = raw.slice(0, zm.index).replace(/[,\s-]+$/, '').trim();
  }
  const formats = [...extraFormats, ...DEFAULT_FORMATS];
  const tryParse = (text: string): DateTime | null => {
    for (const f of formats) {
      for (const t of TIME_SUFFIXES) {
        const dt = DateTime.fromFormat(text, f + t, { zone: srcZone ?? zone, locale: 'en' });
        if (dt.isValid) return dt;
      }
    }
    return null;
  };
  let dt = tryParse(body);
  if (!dt) {
    // pull a date-looking substring out of surrounding text ("Deadline: 12 Dec 2026 23:59")
    const candidates = [
      /\d{4}-\d{2}-\d{2}/, /\d{1,2}[\s-][A-Za-z]{3,9}[\s-,]+\d{4}/, /[A-Za-z]{3,9}\.? \d{1,2},? \d{4}/,
      /\d{1,2}[/.-]\d{1,2}[/.-]\d{4}/,
    ];
    for (const re of candidates) {
      const m = re.exec(body);
      if (m) {
        dt = tryParse(m[0].replace(/\./g, '').replace(/\s+/g, ' ').replace(/,(?=\S)/, ', '));
        if (dt) break;
      }
    }
  }
  if (!dt) return null;
  return srcZone ? dt.setZone(zone).toISODate() : dt.toISODate();
}

/** "6 weeks" → 1.5, "120 working days" → 6 (20 days/month), "1 year" → 12. */
export function parseDurationMonths(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined || input === '') return null;
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 10) / 10 : null;
  const s = input.toLowerCase();
  const m = /(\d+(?:\.\d+)?)\s*(working\s+days?|person[-\s]days?|days?|weeks?|months?|years?|yrs?|mos?)/.exec(s);
  let v: number | null = null;
  if (m) {
    const n = parseFloat(m[1]);
    const unit = m[2];
    if (/working|person/.test(unit)) v = n / 20;
    else if (unit.startsWith('day')) v = n / 30;
    else if (unit.startsWith('week')) v = n / 4;
    else if (unit.startsWith('mo')) v = n;
    else v = n * 12;
  } else if (/^\s*\d+(\.\d+)?\s*$/.test(s)) {
    v = parseFloat(s);
  }
  return v === null ? null : Math.round(v * 10) / 10;
}

export function normalizeConsultantType(s: string | null | undefined): ConsultantType | null {
  if (!s) return null;
  const t = s.toLowerCase();
  if (['individual', 'firm', 'ngo', 'either'].includes(t)) return t as ConsultantType;
  const ind = /individual|\bic\b|national consultant|international consultant/.test(t);
  const firm = /firm|company|consulting services|\bqcbs\b|\bcqs\b/.test(t);
  const ngo = /\bngo\b|\bcso\b|civil society|non-?governmental|non-profit|women'?s organi[sz]ation|responsible part/.test(t);
  if (ngo && !ind && !firm) return 'ngo';
  if (ind && firm) return 'either';
  if (ind) return 'individual';
  if (firm) return 'firm';
  return null;
}

export interface NormalizeOptions { fragmentRouted?: boolean; dateFormats?: string[]; }

export function normalizeFields(f: Partial<ProjectFields>, opts: NormalizeOptions = {}): ProjectFields {
  const url = normText(f.related_url ?? null);
  let related: string | null = null;
  if (url && isHttpUrl(url)) {
    related = canonicalUrl(url, { fragmentRouted: opts.fragmentRouted });
  }
  const months = typeof f.engagement_period_months === 'number'
    ? Math.round(f.engagement_period_months * 10) / 10
    : parseDurationMonths(f.engagement_period_months as unknown as string);
  return {
    project_name: normText(f.project_name),
    location: normalizeLocation(f.location),
    sector: normText(f.sector),
    expertise: normText(f.expertise),
    consultant_type: normalizeConsultantType(f.consultant_type),
    engagement_period_months: months !== null && months >= 0 ? months : null,
    published_date: parseDate(f.published_date, opts.dateFormats),
    deadline: parseDate(f.deadline, opts.dateFormats),
    related_url: related,
  };
}
