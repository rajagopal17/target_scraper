// Exports the projects table to a CSV in ./data (git-ignored, so it is never pushed).
// It goes through the running service's GET /api/v1/projects/export, which writes the 12 contract columns.
//
// Usage: node scripts/export-csv.mjs [--status all|active|expired] [--site <id>] [--out <file>]
//   defaults: --status all, out = data/projects-YYYY-MM-DD.csv
// Env: SCRAPER_URL (default http://localhost:8085); SCRAPER_API_KEY (otherwise read from .env).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function apiKey() {
  if (process.env.SCRAPER_API_KEY) return process.env.SCRAPER_API_KEY;
  try {
    const line = readFileSync('.env', 'utf8').split(/\r?\n/).find((l) => l.startsWith('SCRAPER_API_KEY='));
    if (line) return line.slice('SCRAPER_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  } catch { /* no .env */ }
  return 'dev-local-key'; // docker-compose default
}

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

const params = new URLSearchParams({ status: opt('status') ?? 'all' });
if (opt('site')) params.set('site', opt('site'));
const out = resolve(opt('out') ?? `data/projects-${new Date().toISOString().slice(0, 10)}.csv`);

const base = process.env.SCRAPER_URL ?? 'http://localhost:8085';
let res;
try {
  res = await fetch(`${base}/api/v1/projects/export?${params}`, { headers: { 'x-api-key': apiKey() } });
} catch (e) {
  console.error(`cannot reach ${base} (is the container up? docker compose up -d): ${e.message}`);
  process.exit(1);
}
if (!res.ok) {
  console.error(`export failed: HTTP ${res.status} ${await res.text()}`);
  process.exit(1);
}
const csv = await res.text();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, '﻿' + csv, 'utf8'); // BOM so Excel reads UTF-8 (en dashes, ë, etc.) correctly
console.log(`wrote ${csv.trimEnd().split('\n').length - 1} rows to ${out}`);
