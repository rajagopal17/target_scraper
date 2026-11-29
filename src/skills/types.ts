import type { ProjectFields } from '../core/types.js';
import type { DriftClass } from '../core/errors.js';
import type { CleanPage } from '../extract/cleaner.js';

export interface Candidate {
  url: string;
  fields: Partial<ProjectFields>;   // from deterministic mappings (already parsed)
  listingText: string;              // item's cleaned text (for LLM)
  itemHash: string;                 // sha256 of listing text + deterministic fields
  detail?: CleanPage;
  detailHtml?: string;
  detailUrl?: string;
}

export interface DriftSignal {
  kind: DriftClass;
  detail: string;
  selectors?: string[];
}

export interface ExecuteResult {
  candidates: Candidate[];
  pagesVisited: number;
  driftSignals: DriftSignal[];
  stoppedEarly: boolean;
  stopReason?: 'known_page' | 'expired_page' | 'max_pages' | 'budget' | 'robots' | 'drift';
  /** Raw HTML of the first listing page (for self-heal / fixtures). */
  firstPageHtml?: string;
  firstPageUrl?: string;
}
