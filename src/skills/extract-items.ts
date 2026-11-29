import type { ProjectFields } from '../core/types.js';
import { cleanFragment } from '../extract/cleaner.js';
import { sha256 } from '../extract/dedup.js';
import { collapse, parseHtml, parseXml, safeQuery, safeQueryAll } from '../extract/dom.js';
import { parseDate, parseDurationMonths, normText } from '../extract/normalize.js';
import { absolutize, stripTracking } from '../extract/url.js';
import type { FieldMapping, SkillFile } from './schema.js';
import type { Candidate } from './types.js';

type Listing = SkillFile['listing'];
export const FIELD_KEYS = ['project_name', 'related_url', 'location', 'sector', 'expertise', 'consultant_type',
  'engagement_period_months', 'published_date', 'deadline'] as const;

function postProcess(raw: string | null, m: FieldMapping, baseUrl: string, field: string): unknown {
  let v = raw;
  if (v !== null && m.regex) {
    try {
      const mm = new RegExp(m.regex, 'i').exec(v);
      v = mm ? (mm[1] ?? mm[0]) : null;
    } catch { /* invalid regex → ignore */ }
  }
  if (v === null) return null;
  if (field === 'related_url' || m.attr === 'href') {
    const abs = absolutize(v, baseUrl);
    return abs ? stripTracking(abs) : null;
  }
  switch (m.parse) {
    case 'date': return parseDate(v, m.formats ?? []);
    case 'number': { const n = parseFloat(v.replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : null; }
    case 'months': return parseDurationMonths(v);
    default: return normText(v);
  }
}

export function applyHtmlMapping(item: Element, m: FieldMapping, baseUrl: string, field: string): unknown {
  if (m.const !== undefined) return m.const;
  if (m.fallback === 'llm' && !m.selector) return null;
  const el = m.selector ? safeQuery(item, m.selector) : item;
  if (!el) return null;
  const attr = m.attr ?? (field === 'related_url' ? 'href' : 'text');
  let raw: string | null;
  if (attr === 'text') raw = collapse(el.textContent);
  else if (attr === 'html') raw = el.innerHTML;
  else raw = el.getAttribute(attr);
  return postProcess(raw ? raw : null, m, baseUrl, field);
}

/** Minimal JSONPath: `$`, `.key`, `['key']`, `[n]`, `[*]`. */
export function jsonPath(obj: unknown, path: string): unknown[] {
  const tokens: (string | number | '*')[] = [];
  const re = /\.([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[\*\]|\['([^']+)'\]|\["([^"]+)"\]|\.\*/g;
  const p = path.trim().replace(/^\$/, '');
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(p))) {
    if (m.index !== consumed) return [];
    consumed = re.lastIndex;
    if (m[1] !== undefined) tokens.push(m[1]);
    else if (m[2] !== undefined) tokens.push(Number(m[2]));
    else if (m[3] !== undefined) tokens.push(m[3]);
    else if (m[4] !== undefined) tokens.push(m[4]);
    else tokens.push('*');
  }
  if (consumed !== p.length) return [];
  let cur: unknown[] = [obj];
  for (const t of tokens) {
    const next: unknown[] = [];
    for (const c of cur) {
      if (c === null || typeof c !== 'object') continue;
      if (t === '*') next.push(...(Array.isArray(c) ? c : Object.values(c)));
      else {
        const v = (c as Record<string | number, unknown>)[t];
        if (v !== undefined) next.push(v);
      }
    }
    cur = next;
  }
  return cur;
}

function itemHash(text: string, fields: Partial<ProjectFields>): string {
  return sha256(`${text}\n${JSON.stringify(fields)}`);
}

function finishCandidate(fields: Partial<ProjectFields>, listingText: string, fallbackUrl: string | null, pageUrl: string): Candidate {
  const url = (fields.related_url as string | null) ?? fallbackUrl ?? pageUrl;
  return { url, fields, listingText, itemHash: itemHash(listingText, fields) };
}

export function extractHtmlItems(html: string, pageUrl: string, listing: Listing): Candidate[] {
  const doc = parseHtml(html, pageUrl);
  const els = safeQueryAll(doc, listing.item_selector ?? '');
  return els.map((el) => {
    const fields: Partial<ProjectFields> = {};
    for (const k of FIELD_KEYS) {
      const m = listing.fields[k];
      if (m) (fields as Record<string, unknown>)[k] = applyHtmlMapping(el, m, pageUrl, k);
    }
    const firstLink = el.querySelector('a[href]');
    const fallback = firstLink ? absolutize(firstLink.getAttribute('href'), pageUrl) : null;
    return finishCandidate(fields, cleanFragment(el.outerHTML, pageUrl), fallback ? stripTracking(fallback) : null, pageUrl);
  });
}

export function extractJsonItems(data: unknown, pageUrl: string, listing: Listing): Candidate[] {
  const items = jsonPath(data, listing.json_path ?? '$');
  return items.map((it) => {
    const fields: Partial<ProjectFields> = {};
    for (const k of FIELD_KEYS) {
      const m = listing.fields[k];
      if (!m) continue;
      if (m.const !== undefined) { (fields as Record<string, unknown>)[k] = m.const; continue; }
      if (!m.json_path) { (fields as Record<string, unknown>)[k] = null; continue; }
      const v = jsonPath(it, m.json_path)[0];
      const raw = v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);
      (fields as Record<string, unknown>)[k] = postProcess(raw, m, pageUrl, k);
    }
    const text = JSON.stringify(it).slice(0, 2500);
    return finishCandidate(fields, text, null, pageUrl);
  });
}

export function extractRssItems(xml: string, pageUrl: string, listing: Listing): Candidate[] {
  const doc = parseXml(xml);
  const els = [...doc.querySelectorAll('item'), ...doc.querySelectorAll('entry')];
  return els.map((el) => {
    const pick = (sel: string) => collapse(el.querySelector(sel)?.textContent);
    const linkEl = el.querySelector('link');
    const link = linkEl?.getAttribute('href') || collapse(linkEl?.textContent);
    const fields: Partial<ProjectFields> = {
      project_name: normText(pick('title')),
      related_url: absolutize(link, pageUrl),
      published_date: parseDate(pick('pubDate') || pick('published') || pick('updated')),
    };
    for (const k of FIELD_KEYS) {
      const m = listing.fields[k];
      if (m?.selector) (fields as Record<string, unknown>)[k] = applyHtmlMapping(el, m, pageUrl, k);
    }
    const desc = pick('description') || pick('summary') || pick('content');
    return finishCandidate(fields, `${fields.project_name ?? ''}\n${desc}`.slice(0, 2500), null, pageUrl);
  });
}

/** Selector validation used by discovery and self-heal: count ≥ 1 and ≥ 90% non-null name/url. */
export function validateListingOnHtml(html: string, pageUrl: string, listing: Listing): { ok: boolean; count: number; errors: string[]; sample: Candidate[] } {
  const items = extractHtmlItems(html, pageUrl, listing);
  const errors: string[] = [];
  if (items.length < 1) errors.push(`item_selector "${listing.item_selector}" matched 0 elements`);
  if (items.length) {
    const nameRate = items.filter((i) => i.fields.project_name && String(i.fields.project_name).length >= 5).length / items.length;
    const urlRate = items.filter((i) => i.fields.related_url).length / items.length;
    if (nameRate < 0.9) errors.push(`project_name non-null rate ${(nameRate * 100).toFixed(0)}% < 90% (selector ${listing.fields.project_name?.selector ?? '(none)'})`);
    if (urlRate < 0.9) errors.push(`related_url non-null rate ${(urlRate * 100).toFixed(0)}% < 90% (selector ${listing.fields.related_url?.selector ?? '(none)'})`);
  }
  return { ok: errors.length === 0, count: items.length, errors, sample: items.slice(0, 5) };
}
