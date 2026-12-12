import type { Repository } from '../db/repository.js';

/**
 * Per-item cache in `page_cache` under key `item:<url>`:
 * value = `<itemHash>|<outcome>|<dedupHash>`. Lets unchanged items skip detail fetches and LLM calls on re-runs.
 */
export type CachedOutcome = 'stored' | 'excluded' | 'expired';

export interface ItemCacheEntry { itemHash: string; outcome: CachedOutcome; dedupHash: string; }

const key = (url: string) => `item:${url}`;

export async function getItemCache(repo: Repository, siteId: string, url: string): Promise<ItemCacheEntry | null> {
  const v = await repo.getPageHash(siteId, key(url));
  if (!v) return null;
  const [itemHash, outcome, dedupHash] = v.split('|');
  if (!itemHash || !outcome) return null;
  return { itemHash, outcome: outcome as CachedOutcome, dedupHash: dedupHash ?? '' };
}

export async function setItemCache(repo: Repository, siteId: string, url: string, e: ItemCacheEntry): Promise<void> {
  await repo.setPageHash(siteId, key(url), `${e.itemHash}|${e.outcome}|${e.dedupHash}`);
}

/** True when the listing item is byte-identical to the last run and its stored project still exists. */
export async function isUnchangedKnown(repo: Repository, siteId: string, url: string, itemHash: string): Promise<boolean> {
  const c = await getItemCache(repo, siteId, url);
  if (!c || c.itemHash !== itemHash) return false;
  if (c.outcome === 'stored') return repo.isKnown(siteId, c.dedupHash);
  return true;
}
