import { createHash } from 'node:crypto';
import { DATA_FIELDS, type ProjectFields } from '../core/types.js';
import { normUrl } from './url.js';

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

const NOISE = /\b(rfp|eoi|rfq|cfp|ref(erence)?\s*no\.?|call for proposals?|request for (proposals?|expressions? of interest)|selection of|recruitment of)\b/g;

/** Title normalisation for dedup (SPEC 11.6). */
export function norm(s: string): string {
  return s.normalize('NFKC').toLowerCase()
    .replace(NOISE, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export { normUrl };

export function dedupHash(siteId: string, projectName: string, relatedUrl: string): string {
  return sha256(`${siteId}|${norm(projectName)}|${normUrl(relatedUrl)}`);
}

/** Hash over the data fields; used to detect updates. */
export function contentHash(f: ProjectFields): string {
  return sha256(JSON.stringify(DATA_FIELDS.map((k) => f[k] ?? null)));
}
