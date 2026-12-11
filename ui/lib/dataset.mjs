// Reads the CSV exports in data/ (12 contract columns) and turns each row into a project with
// multi-valued dimensions split out, so the browser can facet on them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './paths.mjs';
// Single source of truth for country names (pure data module; Node >= 23.6 strips the TS types).
import { canonicalCountry } from '../../src/extract/countries.ts';

const FILE_RE = /^projects-[\w.-]+\.csv$/;

export function listDatasets() {
  let names = [];
  try { names = readdirSync(DATA_DIR).filter((n) => FILE_RE.test(n)); } catch { /* no data dir yet */ }
  return names
    .map((name) => { const s = statSync(join(DATA_DIR, name)); return { name, bytes: s.size, modified: s.mtime.toISOString() }; })
    .sort((a, b) => b.name.localeCompare(a.name));
}

const cache = new Map(); // name -> { mtimeMs, projects }

/** Loads a dataset by file name (default: newest). Throws on unknown or unsafe names. */
export function loadDataset(name) {
  const list = listDatasets();
  const file = name ?? list[0]?.name;
  if (!file) return { file: null, projects: [] };
  if (!FILE_RE.test(file) || !list.some((d) => d.name === file)) throw Object.assign(new Error(`unknown dataset ${file}`), { status: 404 });
  const path = join(DATA_DIR, file);
  const mtimeMs = statSync(path).mtimeMs;
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return { file, projects: hit.projects };
  const rows = parseCsv(readFileSync(path, 'utf8').replace(/^﻿/, ''));
  const header = rows.shift() ?? [];
  const projects = rows
    .filter((r) => r.length > 1)
    .map((r) => toProject(Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))));
  cache.set(file, { mtimeMs, projects });
  return { file, projects };
}

/** RFC 4180 parser: quoted fields, doubled quotes, embedded commas/newlines. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

function toProject(r) {
  let source = '';
  try { source = new URL(r.related_url).hostname.replace(/^www\./, ''); } catch { /* no url */ }
  return {
    id: Number(r.id),
    name: r.project_name,
    location: r.location,
    countries: splitCountries(r.location),
    sectors: splitList(r.sector, ';'),
    expertise: splitList(r.expertise, ','),
    consultantType: r.consultant_type || 'unspecified',
    engagementMonths: r.engagement_period_months ? Number(r.engagement_period_months) : null,
    published: r.published_date || null,
    deadline: r.deadline || null,
    url: r.related_url,
    source: source || 'unknown',
    scrapedAt: r.scraped_at,
  };
}

function splitList(s, sep) {
  const seen = new Map();
  for (const part of (s ?? '').split(sep)) {
    const v = part.trim();
    if (v && !seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  }
  return [...seen.values()];
}

/**
 * "Armenia, Georgia, Moldova, Ukraine" -> 4 countries; "India, Gujarat" -> India;
 * "Moldova, Republic of" -> Moldova; "Congo, The Democratic Republic of the" -> Democratic Republic of the Congo.
 * Commas are ambiguous (ISO inverted names use them), so whole-string and inverted forms are tried first.
 */
export function splitCountries(loc) {
  const s = (loc ?? '').trim();
  if (!s) return ['Unspecified'];
  const whole = canonicalCountry(s);
  if (whole) return [whole];
  const inv = s.match(/^([^,]+),\s*(?:the\s+)?(.+\bof(?:\s+the)?)$/i); // "X, Y of (the)" -> "Y of (the) X"
  if (inv) {
    const reordered = canonicalCountry(`${inv[2]} ${inv[1]}`) ?? canonicalCountry(inv[1]);
    if (reordered) return [reordered];
  }
  const found = [];
  for (const part of s.split(/[,;/]/)) {
    const c = canonicalCountry(part);
    if (c && !found.includes(c)) found.push(c);
  }
  return found.length ? found : [s];
}
