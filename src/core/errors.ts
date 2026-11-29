/** Error taxonomy (SPEC Appendix A). */

export class ScraperError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ConfigError extends ScraperError {
  constructor(message: string) { super(message, 'CONFIG'); }
}

export type BudgetKind =
  | 'listingPage' | 'detailPage' | 'llmCall' | 'retry' | 'login' | 'selfHeal'
  | 'tokens' | 'wallClock' | 'pages';

export class BudgetExceededError extends ScraperError {
  constructor(public readonly kind: BudgetKind, public readonly scope: 'site' | 'run', detail = '') {
    super(`budget exceeded: ${scope}.${kind}${detail ? ` (${detail})` : ''}`, 'BUDGET_EXCEEDED');
  }
}

export class SchemaInvalidError extends ScraperError {
  constructor(message: string, public readonly raw?: string) { super(message, 'SCHEMA_INVALID'); }
}

export class LlmGuardError extends ScraperError {
  constructor(message: string) { super(message, 'LLM_GUARD'); }
}

export class LlmTransportError extends ScraperError {
  constructor(message: string, public readonly status?: number, public readonly retryAfterMs?: number) {
    super(message, 'LLM_TRANSPORT');
  }
}

export class ReplayMissError extends ScraperError {
  constructor(hash: string) { super(`LLM replay fixture missing: ${hash}`, 'REPLAY_MISS'); }
}

export class SiteBlockedError extends ScraperError {
  constructor(message: string, public readonly reason: 'challenge' | 'http_status') {
    super(message, 'SITE_BLOCKED');
  }
}

export class RobotsDisallowedError extends ScraperError {
  constructor(url: string) { super(`robots.txt disallows ${url}`, 'ROBOTS_DISALLOWED'); }
}

export class NavigationError extends ScraperError {
  constructor(message: string, public readonly status?: number) { super(message, 'NAVIGATION'); }
}

export class CredentialMissingError extends ScraperError {
  constructor(ref: string) { super(`credential missing for ref ${ref}`, 'CREDENTIAL_MISSING'); }
}

export class AuthFailedError extends ScraperError {
  constructor(message: string) { super(message, 'AUTH_FAILED'); }
}

export type DriftClass = 'auth' | 'navigation' | 'selector';

export class DriftError extends ScraperError {
  constructor(public readonly driftClass: DriftClass, message: string) { super(message, 'DRIFT'); }
}

export class SkillIntegrityError extends ScraperError {
  constructor(message: string) { super(message, 'SKILL_INTEGRITY'); }
}

export class RunInProgressError extends ScraperError {
  constructor(public readonly runId: string | null) { super('a run is already in progress', 'RUN_IN_PROGRESS'); }
}

export class NotFoundError extends ScraperError {
  constructor(what: string) { super(`${what} not found`, 'NOT_FOUND'); }
}

export class ConflictError extends ScraperError {
  constructor(message: string) { super(message, 'CONFLICT'); }
}

export class ValidationError extends ScraperError {
  constructor(message: string) { super(message, 'VALIDATION'); }
}

export class AbortedError extends ScraperError {
  constructor() { super('aborted', 'ABORTED'); }
}
