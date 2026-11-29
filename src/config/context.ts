import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ConfigError } from '../core/errors.js';

export const EXPECTED_COLUMNS = [
  'id', 'dedup_hash', 'project_name', 'location', 'sector', 'expertise', 'consultant_type',
  'engagement_period_months', 'published_date', 'deadline', 'related_url', 'scraped_at',
] as const;
export type Column = (typeof EXPECTED_COLUMNS)[number];

export interface ExtractionContext {
  columns: string[];
  contextText: string;
  hash: string;
}

/** Parses `#format` and `#context_for_extraction` sections (case-insensitive, `#`/`##` tolerated). */
export function parseContext(text: string): ExtractionContext {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*#{1,2}\s*([a-z_]+)\s*$/i.exec(line);
    if (m) {
      current = m[1].toLowerCase();
      sections.set(current, []);
      continue;
    }
    if (current) sections.get(current)!.push(line);
  }
  const fmt = sections.get('format');
  const ctx = sections.get('context_for_extraction');
  if (!fmt) throw new ConfigError('extractor context: missing #format section');
  if (!ctx) throw new ConfigError('extractor context: missing #context_for_extraction section');
  const columns = fmt.join(',').split(',').map((c) => c.trim()).filter(Boolean);
  const expected = EXPECTED_COLUMNS.join(',');
  if (columns.join(',') !== expected) {
    throw new ConfigError(`extractor context: #format columns must be exactly "${expected}" (got "${columns.join(',')}")`);
  }
  const contextText = ctx.join('\n').trim();
  if (!contextText) throw new ConfigError('extractor context: #context_for_extraction is empty');
  return { columns, contextText, hash: createHash('sha256').update(text).digest('hex') };
}

export function loadContext(path: string): ExtractionContext {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read extractor context ${path}: ${(e as Error).message}`);
  }
  return parseContext(text);
}
