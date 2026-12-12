import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetGuard, RunBudget } from '../../src/core/budget.js';
import { BudgetExceededError, LlmGuardError, LlmTransportError, ReplayMissError, SchemaInvalidError } from '../../src/core/errors.js';
import { openDb, runMigrations } from '../../src/db/db.js';
import { Repository } from '../../src/db/repository.js';
import { LlmService, ScriptedTransport, toStrictJsonSchema } from '../../src/llm/adapter.js';
import { silentLogger } from '../../src/log/logger.js';
import { SecretRegistry } from '../../src/security/credentials.js';
import { testConfig } from '../helpers/app.js';

const Out = z.object({ answer: z.string(), n: z.number().min(0).max(10) });
const req = (user = 'what?') => ({ tier: 'cheap' as const, purpose: 'test', system: 'sys', user, schema: Out, schemaName: 'out' });
const ctx = { runId: 'r', siteId: 's' };

function svc(respond: (r: { schemaName: string; user: string }) => unknown, o: Partial<ConstructorParameters<typeof LlmService>[0]> = {}) {
  const db = openDb(':memory:');
  runMigrations(db);
  const repo = new Repository(db);
  const transport = new ScriptedTransport(respond, 'openai');
  const s = new LlmService({ config: testConfig(), transports: { openai: transport }, repo, logger: silentLogger(), mode: 'live', sleep: async () => undefined, ...o });
  return { s, transport, repo };
}

describe('LLM adapter (F5)', () => {
  it('returns validated data and logs tokens + cost', async () => {
    const { s, repo } = svc(() => ({ answer: 'ok', n: 3 }));
    const r = await s.complete(req(), ctx);
    expect(r.data).toEqual({ answer: 'ok', n: 3 });
    const row = repo.db.prepare('SELECT * FROM extraction_log').get() as Record<string, number | string>;
    expect(row.model).toBe('gpt-5.4-mini');
    expect(row.input_tokens).toBeGreaterThan(0);
    expect(row.cost_usd).toBeGreaterThan(0);
    expect(String(row.prompt_hash)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('prices dated model ids by their configured prefix', () => {
    const { s } = svc(() => ({}));
    expect(s.costUsd('gpt-5-mini-2025-08-07', { input: 1_000_000, output: 0, cached: 0 })).toBeCloseTo(0.25);
    expect(s.costUsd('unknown-model', { input: 1_000_000, output: 0, cached: 0 })).toBe(0);
  });

  it('makes exactly one repair call on schema failure, then succeeds', async () => {
    const { s, transport } = svc((r) => (r.schemaName === 'out' && !r.user.startsWith('Validation error') ? { answer: 'x', n: 99 } : { answer: 'x', n: 9 }));
    const r = await s.complete(req(), ctx);
    expect(r.data.n).toBe(9);
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1].user).toMatch(/Validation error/);
  });

  it('throws SchemaInvalidError after a failed repair', async () => {
    const { s, transport } = svc(() => 'not json at all');
    await expect(s.complete(req(), ctx)).rejects.toBeInstanceOf(SchemaInvalidError);
    expect(transport.calls).toHaveLength(2);
  });

  it('retries 429/5xx twice with backoff, honouring retry-after', async () => {
    let n = 0;
    const waits: number[] = [];
    const { s } = svc(() => (++n < 3 ? new LlmTransportError('rate', 429, 5000) : { answer: 'ok', n: 1 }), { sleep: async (ms) => { waits.push(ms); } });
    await s.complete(req(), ctx);
    expect(waits).toEqual([5000, 8000]);
  });

  it('does not retry other 4xx', async () => {
    let n = 0;
    const { s } = svc(() => { n++; return new LlmTransportError('bad', 400); });
    await expect(s.complete(req(), ctx)).rejects.toBeInstanceOf(LlmTransportError);
    expect(n).toBe(1);
  });

  it('guards against secret-like content and known credential values', async () => {
    const secrets = new SecretRegistry();
    secrets.add({ username: 'svc-user-01', password: 'S3cr3t!pw' });
    const { s, transport } = svc(() => ({ answer: 'ok', n: 1 }), { secrets });
    await expect(s.complete(req('login with password: hunter22'), ctx)).rejects.toBeInstanceOf(LlmGuardError);
    await expect(s.complete(req('Cookie: sessionid=abcdef'), ctx)).rejects.toBeInstanceOf(LlmGuardError);
    await expect(s.complete(req('page text S3cr3t!pw here'), ctx)).rejects.toBeInstanceOf(LlmGuardError);
    expect(transport.calls).toHaveLength(0);
    await expect(s.complete(req('This site uses cookies. Forgot password?'), ctx)).resolves.toBeTruthy();
  });

  it('checks the budget before calling', async () => {
    const { s, transport } = svc(() => ({ answer: 'ok', n: 1 }));
    const run = new RunBudget(1e9, 3600);
    const g = new BudgetGuard({ ...testConfig().budgets.perSiteDefault, llmTokens: 100 }, run);
    await expect(s.complete(req(), { ...ctx, budget: g })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(transport.calls).toHaveLength(0);
    g.dispose();
  });

  it('record then replay (zero tokens); replay miss throws', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'llmfx-'));
    const rec = svc(() => ({ answer: 'recorded', n: 2 }), { mode: 'record', fixturesDir: dir });
    await rec.s.complete(req('q1'), ctx);
    const rep = svc(() => { throw new Error('must not call'); }, { mode: 'replay', fixturesDir: dir });
    const r = await rep.s.complete(req('q1'), ctx);
    expect(r.data.answer).toBe('recorded');
    expect(r.usage.input + r.usage.output).toBe(0);
    await expect(rep.s.complete(req('q2'), ctx)).rejects.toBeInstanceOf(ReplayMissError);
  });

  it('emits an OpenAI strict-compatible JSON schema', () => {
    const js = toStrictJsonSchema(Out) as { additionalProperties: boolean; required: string[]; properties: Record<string, Record<string, unknown>> };
    expect(js.additionalProperties).toBe(false);
    expect(js.required).toEqual(['answer', 'n']);
    expect(js.properties.n.minimum).toBeUndefined();
  });
});
