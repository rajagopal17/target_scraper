/** Shared domain types. */

export const DATA_FIELDS = [
  'project_name', 'location', 'sector', 'expertise', 'consultant_type',
  'engagement_period_months', 'published_date', 'deadline', 'related_url',
] as const;
export type DataField = (typeof DATA_FIELDS)[number];

export type ConsultantType = 'individual' | 'firm' | 'ngo' | 'either';

export interface ProjectFields {
  project_name: string | null;
  location: string | null;
  sector: string | null;
  expertise: string | null;
  consultant_type: ConsultantType | null;
  engagement_period_months: number | null;
  published_date: string | null;
  deadline: string | null;
  related_url: string | null;
}

/** A validated record ready to store (mandatory fields present). */
export interface ProjectRecord extends ProjectFields {
  project_name: string;
  related_url: string;
  dedup_hash: string;
}

/** Exactly the 12 output-contract columns. */
export interface Project12 {
  id: number | null;
  dedup_hash: string;
  project_name: string;
  location: string | null;
  sector: string | null;
  expertise: string | null;
  consultant_type: string | null;
  engagement_period_months: number | null;
  published_date: string | null;
  deadline: string | null;
  related_url: string;
  scraped_at: string;
}

export type ItemOutcome = 'new' | 'updated' | 'unchanged' | 'excluded' | 'expired' | 'review';

export interface Counts {
  seen: number; new: number; updated: number; unchanged: number;
  excluded: number; expired: number; review: number;
}
export const emptyCounts = (): Counts => ({ seen: 0, new: 0, updated: 0, unchanged: 0, excluded: 0, expired: 0, review: 0 });

export type SiteRunStatus =
  | 'ok' | 'discovery_drafted' | 'budget_exceeded' | 'auth_failed' | 'needs_manual_login'
  | 'drift_stopped' | 'unapproved_recipe' | 'error' | 'skipped' | 'blocked' | 'aborted';

export type RunStatus = 'running' | 'completed' | 'completed_with_errors' | 'failed' | 'aborted';

export type AttentionKind =
  | 'skill_awaiting_approval' | 'drift_stopped' | 'auth_failed' | 'needs_manual_login'
  | 'budget_exceeded' | 'review_queue' | 'unapproved_recipe_used' | 'skill_integrity' | 'blocked' | 'feed_error';

export type ReviewReason = 'missing_mandatory' | 'schema_invalid' | 'low_confidence' | 'parse_error';

export interface RunContext {
  runId: string;
  siteId: string;
  skillVersion?: number;
}

export const nowIso = (): string => new Date().toISOString();
