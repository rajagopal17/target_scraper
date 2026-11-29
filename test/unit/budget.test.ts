import { describe, expect, it } from 'vitest';
import { BudgetGuard, RunBudget } from '../../src/core/budget.js';
import { BudgetExceededError } from '../../src/core/errors.js';
import type { SiteBudget } from '../../src/config/schema.js';

const B: SiteBudget = {
  listingPages: 2, detailPages: 3, navRetries: 1, loginAttempts: 2, llmCalls: 2, llmTokens: 1000,
  selfHealAttempts: 1, wallClockSec: 60, requestDelayMs: [0, 0],
};

const clock = () => { let t = 0; const f = () => t; return Object.assign(f, { advance: (ms: number) => { t += ms; } }); };

describe('BudgetGuard (F6)', () => {
  it.each([
    ['listingPage', 2], ['detailPage', 3], ['retry', 1], ['login', 2], ['llmCall', 2], ['selfHeal', 1],
  ] as const)('enforces %s limit %i', (kind, limit) => {
    const c = clock();
    const g = new BudgetGuard(B, new RunBudget(1e9, 3600, c), c);
    for (let i = 0; i < limit; i++) g.consume(kind);
    expect(() => g.consume(kind)).toThrow(BudgetExceededError);
    expect(g.canConsume(kind)).toBe(false);
  });

  it('reserves and settles tokens against the site cap', () => {
    const c = clock();
    const g = new BudgetGuard(B, new RunBudget(1e9, 3600, c), c);
    g.reserveTokens(600);
    g.settleTokens(300);
    expect(g.tokens()).toBe(300);
    g.reserveTokens(700);
    expect(() => g.reserveTokens(100)).toThrow(/site.tokens/);
  });

  it('run-level token cap stops later sites', () => {
    const c = clock();
    const run = new RunBudget(1500, 3600, c);
    const site1 = new BudgetGuard(B, run, c);
    site1.reserveTokens(900); site1.settleTokens(900);
    const site2 = new BudgetGuard(B, run, c);
    site2.reserveTokens(500); site2.settleTokens(600);
    expect(run.exhausted()).toBe(true);
    const site3 = new BudgetGuard(B, run, c);
    try { site3.reserveTokens(10); expect.unreachable(); } catch (e) {
      expect(e).toBeInstanceOf(BudgetExceededError);
      expect((e as BudgetExceededError).scope).toBe('run');
    }
  });

  it('enforces wall clock', () => {
    const c = clock();
    const g = new BudgetGuard(B, new RunBudget(1e9, 3600, c), c);
    c.advance(61_000);
    expect(() => g.consume('listingPage')).toThrow(/wallClock/);
    expect(g.timeLeftMs()).toBe(0);
  });

  it('enforces combined page budget (discovery)', () => {
    const c = clock();
    const g = new BudgetGuard({ ...B, listingPages: 10, detailPages: 10, totalPages: 3 }, new RunBudget(1e9, 3600, c), c);
    g.consume('listingPage'); g.consume('detailPage'); g.consume('detailPage');
    expect(() => g.consume('listingPage')).toThrow(/pages/);
  });
});
