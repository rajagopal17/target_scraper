// Where the addon finds the scraper's outputs. The UI only reads the published CSV export, the log files
// and runs the existing npm scripts; it never imports the service code or opens the SQLite database.
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DATA_DIR = resolve(ROOT, process.env.UI_DATA_DIR ?? 'data');
export const LOGS_DIR = resolve(ROOT, process.env.UI_LOGS_DIR ?? 'logs');

/** Loads ../.env into process.env without overriding values already set (tolerates `KEY =value`). */
export function loadEnv() {
  let text;
  try { text = readFileSync(resolve(ROOT, '.env'), 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
}
