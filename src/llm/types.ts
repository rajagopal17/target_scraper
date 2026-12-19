import type { z } from 'zod';
import type { BudgetGuard } from '../core/budget.js';

export type Tier = 'cheap' | 'smart';

export interface LlmRequest<T> {
  tier: Tier;
  purpose: 'classify_extract' | 'discovery' | 'selfheal' | 'pdf_enrich' | 'repair' | string;
  system: string;           // static part (cache-friendly), sent first
  user: string;             // dynamic part
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens?: number;
}

export interface LlmUsage { input: number; output: number; cached: number; }

export interface LlmResult<T> {
  data: T;
  usage: LlmUsage;
  model: string;
  /** extraction_log row id of the (last) call, so callers can attach decisions. */
  logId: number | null;
}

export interface LlmCallContext {
  runId: string;
  siteId: string;
  skillVersion?: number;
  budget?: BudgetGuard;
  signal?: AbortSignal;
}

export interface LlmProvider {
  complete<T>(req: LlmRequest<T>, ctx: LlmCallContext): Promise<LlmResult<T>>;
  /** Hot reload: apply a freshly loaded config (models, pricing) before a run. */
  configure?(config: import('../config/schema.js').ScraperConfig): void;
}

/** Reasoning setting; which values a model accepts depends on the model (gpt-5.4 family: none..xhigh, gpt-5: minimal..high). */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** Provider-specific wire call. Everything else (budget, retries, validation, logging) is shared. */
export interface TransportRequest {
  model: string;
  system: string;
  user: string;
  jsonSchema: Record<string, unknown>;
  schemaName: string;
  maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort;
  /** Provider key for this call (see llm/keys.ts); the transport's own default when absent. */
  apiKey?: string;
  signal?: AbortSignal;
}

export interface TransportResponse {
  text: string;          // raw JSON text
  usage: LlmUsage;
  model: string;
}

export interface ModelTransport {
  readonly provider: string;
  call(req: TransportRequest): Promise<TransportResponse>;
}
