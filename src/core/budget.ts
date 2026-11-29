import type { SiteBudget } from '../config/schema.js';
import { BudgetExceededError, type BudgetKind } from './errors.js';

export type ConsumeKind = 'listingPage' | 'detailPage' | 'llmCall' | 'retry' | 'login' | 'selfHeal';

const LIMIT_KEY: Record<ConsumeKind, keyof SiteBudget> = {
  listingPage: 'listingPages',
  detailPage: 'detailPages',
  llmCall: 'llmCalls',
  retry: 'navRetries',
  login: 'loginAttempts',
  selfHeal: 'selfHealAttempts',
};

export interface BudgetSnapshot {
  used: Record<ConsumeKind, number> & { tokens: number; pages: number };
  limits: SiteBudget;
  runTokensUsed: number;
  runTokensCap: number;
  timeLeftMs: number;
}

type Clock = () => number;

/** Shared across all sites of one run. */
export class RunBudget {
  tokensUsed = 0;
  reserved = 0;
  /** Set when a run-scoped budget error occurred; later sites are skipped. */
  stopped = false;
  readonly deadline: number;
  constructor(public readonly tokensCap: number, wallClockSec: number, private readonly clock: Clock = Date.now) {
    this.deadline = this.clock() + wallClockSec * 1000;
  }
  exhausted(): boolean {
    return this.stopped || this.tokensUsed >= this.tokensCap || this.clock() >= this.deadline;
  }
  timeLeftMs(): number {
    return Math.max(0, this.deadline - this.clock());
  }
}

/** Per-site guard; also enforces the run-level token cap and wall clock (SPEC F6). */
export class BudgetGuard {
  private readonly used: Record<ConsumeKind, number> = { listingPage: 0, detailPage: 0, llmCall: 0, retry: 0, login: 0, selfHeal: 0 };
  private pages = 0;
  private tokensUsed = 0;
  private readonly reservations: number[] = [];
  private readonly siteDeadline: number;
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    public readonly effective: SiteBudget,
    public readonly run: RunBudget,
    private readonly clock: Clock = Date.now,
    parentSignal?: AbortSignal,
  ) {
    this.siteDeadline = this.clock() + effective.wallClockSec * 1000;
    const ms = this.timeLeftMs();
    if (clock === Date.now) {
      this.timer = setTimeout(() => this.controller.abort(new BudgetExceededError('wallClock', 'site')), ms);
      this.timer.unref?.();
    }
    if (parentSignal) {
      if (parentSignal.aborted) this.controller.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', () => this.controller.abort(parentSignal.reason), { once: true });
    }
  }

  /** Aborts at the wall-clock deadline or when the run is aborted; pass to Playwright/LLM calls. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  checkTime(): void {
    if (this.clock() >= this.run.deadline) throw new BudgetExceededError('wallClock', 'run');
    if (this.clock() >= this.siteDeadline) throw new BudgetExceededError('wallClock', 'site');
    if (this.controller.signal.aborted) {
      const r = this.controller.signal.reason;
      throw r instanceof Error ? r : new BudgetExceededError('wallClock', 'site');
    }
  }

  consume(kind: ConsumeKind, n = 1): void {
    this.checkTime();
    const limit = this.effective[LIMIT_KEY[kind]] as number;
    if (this.used[kind] + n > limit) throw new BudgetExceededError(kind as BudgetKind, 'site', `${this.used[kind]}/${limit}`);
    if ((kind === 'listingPage' || kind === 'detailPage') && this.effective.totalPages !== undefined) {
      if (this.pages + n > this.effective.totalPages) throw new BudgetExceededError('pages', 'site', `${this.pages}/${this.effective.totalPages}`);
      this.pages += n;
    }
    this.used[kind] += n;
  }

  canConsume(kind: ConsumeKind, n = 1): boolean {
    const limit = this.effective[LIMIT_KEY[kind]] as number;
    if (this.used[kind] + n > limit) return false;
    if ((kind === 'listingPage' || kind === 'detailPage') && this.effective.totalPages !== undefined) {
      return this.pages + n <= this.effective.totalPages;
    }
    return true;
  }

  private reservedSum(): number {
    return this.reservations.reduce((a, b) => a + b, 0);
  }

  reserveTokens(estimate: number): void {
    this.checkTime();
    if (this.tokensUsed + this.reservedSum() + estimate > this.effective.llmTokens) {
      throw new BudgetExceededError('tokens', 'site', `${this.tokensUsed}+${estimate} > ${this.effective.llmTokens}`);
    }
    if (this.run.tokensUsed + this.run.reserved + estimate > this.run.tokensCap) {
      throw new BudgetExceededError('tokens', 'run', `${this.run.tokensUsed}+${estimate} > ${this.run.tokensCap}`);
    }
    this.reservations.push(estimate);
    this.run.reserved += estimate;
  }

  /** Settles the oldest reservation with the actual token usage. */
  settleTokens(actual: number): void {
    const r = this.reservations.shift() ?? 0;
    this.run.reserved = Math.max(0, this.run.reserved - r);
    this.tokensUsed += actual;
    this.run.tokensUsed += actual;
  }

  /** Releases the oldest reservation without usage (e.g. the call failed before reaching the model). */
  releaseReservation(): void {
    const r = this.reservations.shift() ?? 0;
    this.run.reserved = Math.max(0, this.run.reserved - r);
  }

  tokens(): number {
    return this.tokensUsed;
  }

  remaining(): BudgetSnapshot {
    return {
      used: { ...this.used, tokens: this.tokensUsed, pages: this.pages },
      limits: this.effective,
      runTokensUsed: this.run.tokensUsed,
      runTokensCap: this.run.tokensCap,
      timeLeftMs: this.timeLeftMs(),
    };
  }

  timeLeftMs(): number {
    return Math.max(0, Math.min(this.siteDeadline, this.run.deadline) - this.clock());
  }
}
