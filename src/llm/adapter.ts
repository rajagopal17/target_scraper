import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ScraperConfig } from '../config/schema.js';
import {
  BudgetExceededError, LlmGuardError, LlmTransportError, ReplayMissError, SchemaInvalidError,
} from '../core/errors.js';
import type { Repository } from '../db/repository.js';
import { sha256 } from '../extract/dedup.js';
import type { Logger } from '../log/logger.js';
import type { SecretRegistry } from '../security/credentials.js';
import { llmApiKey } from './keys.js';
import type {
  LlmCallContext, LlmProvider, LlmRequest, LlmResult, LlmUsage, ModelTransport, Tier, TransportResponse,
  ReasoningEffort,
} from './types.js';

export type LlmMode = 'live' | 'record' | 'replay';

/** Defensive guard: key/value-shaped secrets in prompt content. Plain words like "cookie banner" are allowed. */
const SECRET_SHAPE = /\b(password|passwd|pwd|cookie|set-cookie)\s*[:=]\s*["']?[^\s"',;]{4,}/i;

const UNSUPPORTED_KEYWORDS = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength',
  'pattern', 'format', 'default', 'minItems', 'maxItems', '$schema', 'multipleOf']);

/** zod → JSON schema accepted by OpenAI strict mode (bounds are still enforced by zod afterwards). */
export function toStrictJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const raw = zodToJsonSchema(schema, { $refStrategy: 'none', target: 'openAi' }) as Record<string, unknown>;
  const clean = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(clean);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) if (!UNSUPPORTED_KEYWORDS.has(k)) out[k] = clean(v);
      if (out.type === 'object' && out.properties) {
        out.additionalProperties = false;
        out.required = Object.keys(out.properties as object);
      }
      return out;
    }
    return node;
  };
  return clean(raw) as Record<string, unknown>;
}

export interface LlmServiceOptions {
  config: ScraperConfig;
  transports: Record<string, ModelTransport>;   // keyed by provider name
  repo: Repository | null;
  logger: Logger;
  mode?: LlmMode;
  fixturesDir?: string;
  secrets?: SecretRegistry;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
}

interface Fixture { model: string; text: string; usage: LlmUsage; schemaName: string; }

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class LlmService implements LlmProvider {
  private readonly mode: LlmMode;
  private readonly fixturesDir: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryDelays: number[];

  constructor(private readonly o: LlmServiceOptions) {
    this.mode = o.mode ?? ((process.env.LLM_MODE as LlmMode) || 'live');
    this.fixturesDir = o.fixturesDir ?? 'test/fixtures/llm';
    this.sleep = o.sleep ?? defaultSleep;
    this.retryDelays = o.retryDelaysMs ?? [2000, 8000];
  }

  configure(config: ScraperConfig): void {
    this.o.config = config;
  }

  private tierCfg(tier: Tier) {
    return this.o.config.llm[tier];
  }

  costUsd(model: string, u: LlmUsage): number {
    // the API reports dated ids (e.g. gpt-5-mini-2025-08-07): fall back to the longest configured prefix
    const pricing = this.o.config.llm.pricing;
    const key = pricing[model] ? model : Object.keys(pricing).filter((k) => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    const p = key ? pricing[key] : undefined;
    if (!p) return 0;
    const uncached = Math.max(0, u.input - u.cached);
    return (uncached * p.input + u.cached * (p.cachedInput ?? p.input) + u.output * p.output) / 1_000_000;
  }

  private guard(req: LlmRequest<unknown>): void {
    if (SECRET_SHAPE.test(req.user)) throw new LlmGuardError('LLM input contains a secret-like key/value; refusing to send');
    if (this.o.secrets?.containsSecret(req.user) || this.o.secrets?.containsSecret(req.system)) {
      throw new LlmGuardError('LLM input contains a credential value; refusing to send');
    }
  }

  async complete<T>(req: LlmRequest<T>, ctx: LlmCallContext): Promise<LlmResult<T>> {
    this.guard(req as LlmRequest<unknown>);
    const first = await this.callOnce(req, ctx, req.purpose);
    const parsed = this.parse(req.schema, first.text);
    if (parsed.ok) return { data: parsed.data, usage: first.usage, model: first.model, logId: first.logId };

    // one repair call on the cheap tier
    const repairReq: LlmRequest<T> = {
      ...req,
      tier: 'cheap',
      purpose: 'repair',
      system: 'You repair JSON so it validates against the given JSON schema. Output only the corrected JSON object. Do not invent new facts; use null for unknown values.',
      user: `Validation error:\n${parsed.error}\n\nInvalid JSON:\n${first.text.slice(0, 20_000)}`,
    };
    const second = await this.callOnce(repairReq, ctx, 'repair');
    const reparsed = this.parse(req.schema, second.text);
    if (!reparsed.ok) throw new SchemaInvalidError(`LLM output failed validation after repair: ${reparsed.error}`, second.text);
    const usage = {
      input: first.usage.input + second.usage.input,
      output: first.usage.output + second.usage.output,
      cached: first.usage.cached + second.usage.cached,
    };
    return { data: reparsed.data, usage, model: second.model, logId: second.logId };
  }

  private parse<T>(schema: z.ZodType<T>, text: string): { ok: true; data: T } | { ok: false; error: string } {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return { ok: false, error: `not JSON: ${(e as Error).message}` };
    }
    const r = schema.safeParse(json);
    if (r.success) return { ok: true, data: r.data };
    return { ok: false, error: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }

  private async callOnce<T>(req: LlmRequest<T>, ctx: LlmCallContext, purpose: string):
    Promise<TransportResponse & { logId: number | null }> {
    const tier = this.tierCfg(req.tier);
    const maxOut = req.maxOutputTokens ?? tier.maxOutputTokens;
    const estimate = Math.ceil((req.system.length + req.user.length) / 4) + maxOut;
    const budget = ctx.budget;
    budget?.consume('llmCall');
    budget?.reserveTokens(estimate);
    const promptHash = sha256(req.system + req.user);
    let res: TransportResponse;
    try {
      res = await this.dispatch(req, tier, maxOut, promptHash, ctx.signal ?? budget?.signal);
    } catch (e) {
      budget?.releaseReservation();
      throw e;
    }
    const total = res.usage.input + res.usage.output;
    budget?.settleTokens(total);
    const cost = this.costUsd(res.model, res.usage);
    const logId = await this.o.repo?.logLlmCall({
      runId: ctx.runId, siteId: ctx.siteId, skillVersion: ctx.skillVersion, purpose,
      provider: tier.provider, model: res.model, inputTokens: res.usage.input, outputTokens: res.usage.output,
      cachedTokens: res.usage.cached, costUsd: cost, promptHash,
    }) ?? null;
    this.o.logger.debug({ purpose, model: res.model, usage: res.usage, cost, siteId: ctx.siteId }, 'llm call');
    return { ...res, logId };
  }

  private async dispatch<T>(req: LlmRequest<T>, tier: { provider: string; model: string; reasoningEffort?: ReasoningEffort }, maxOut: number,
    promptHash: string, signal?: AbortSignal): Promise<TransportResponse> {
    const fixtureFile = path.join(this.fixturesDir, `${promptHash}.json`);
    if (this.mode === 'replay') {
      try {
        const fx = JSON.parse(await readFile(fixtureFile, 'utf8')) as Fixture;
        return { text: fx.text, usage: { input: 0, output: 0, cached: 0 }, model: fx.model };
      } catch {
        throw new ReplayMissError(promptHash);
      }
    }
    const transport = this.o.transports[tier.provider];
    if (!transport) throw new LlmTransportError(`no transport for provider ${tier.provider}`, 400);
    const jsonSchema = toStrictJsonSchema(req.schema as unknown as z.ZodTypeAny);
    let attempt = 0;
    for (;;) {
      try {
        const res = await transport.call({
          model: tier.model, system: req.system, user: req.user, jsonSchema, schemaName: req.schemaName,
          maxOutputTokens: maxOut, reasoningEffort: tier.reasoningEffort, apiKey: llmApiKey(req.tier, tier.provider), signal,
        });
        if (this.mode === 'record') {
          await mkdir(this.fixturesDir, { recursive: true });
          const fx: Fixture = { model: res.model, text: res.text, usage: res.usage, schemaName: req.schemaName };
          await writeFile(fixtureFile, JSON.stringify(fx, null, 2));
        }
        return res;
      } catch (e) {
        if (e instanceof BudgetExceededError) throw e;
        const retryable = e instanceof LlmTransportError && (e.status === undefined || e.status === 429 || e.status >= 500);
        if (!retryable || attempt >= this.retryDelays.length || signal?.aborted) throw e;
        const wait = Math.max(this.retryDelays[attempt], (e as LlmTransportError).retryAfterMs ?? 0);
        this.o.logger.warn({ attempt: attempt + 1, wait, err: (e as Error).message }, 'llm retry');
        attempt++;
        await this.sleep(wait);
      }
    }
  }
}

/** Deterministic in-process transport for tests and offline fixture runs. */
export class ScriptedTransport implements ModelTransport {
  readonly provider: string;
  readonly calls: { schemaName: string; system: string; user: string }[] = [];
  constructor(
    private readonly respond: (req: { schemaName: string; system: string; user: string }) => unknown,
    provider = 'fake',
  ) {
    this.provider = provider;
  }
  async call(req: { schemaName: string; system: string; user: string; model: string }): Promise<TransportResponse> {
    this.calls.push({ schemaName: req.schemaName, system: req.system, user: req.user });
    const out = await this.respond(req);
    if (out instanceof Error) throw out;
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    return {
      text,
      model: req.model,
      usage: { input: Math.ceil((req.system.length + req.user.length) / 4), output: Math.ceil(text.length / 4), cached: 0 },
    };
  }
}
