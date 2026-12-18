import Anthropic from '@anthropic-ai/sdk';
import { LlmTransportError } from '../core/errors.js';
import { MISSING_KEY_HINT } from './keys.js';
import type { ModelTransport, ReasoningEffort, TransportRequest, TransportResponse } from './types.js';

/** Models that take server-side refusal fallbacks (beta): a declined request is re-run on a fallback model in the same call. */
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/;
/** Older models that reject `output_config.effort`. */
const NO_EFFORT_MODELS = /^claude-(haiku-4|sonnet-4-5|3)/;

/** Claude's effort has no "none"/"minimal" (thinking is always on for current models): those map to its lowest, "low". */
function effortFor(e?: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  if (!e) return undefined;
  return e === 'none' || e === 'minimal' ? 'low' : e;
}

/**
 * Anthropic structured outputs (`output_config.format: json_schema`), the counterpart of OpenAITransport.
 * The key comes per call (LLM_API_KEY, see llm/keys.ts). Static system content is cached.
 */
export class AnthropicTransport implements ModelTransport {
  readonly provider = 'anthropic';
  private readonly clients = new Map<string, Anthropic>();

  /** `apiKey`: used when a request carries none (tests, scripts). */
  constructor(private readonly apiKey?: string, private readonly timeoutMs = 300_000) {}

  /** One client per key, built on first use, so a config that never calls Claude needs no key. */
  private clientFor(key: string): Anthropic {
    let c = this.clients.get(key);
    if (!c) this.clients.set(key, (c = new Anthropic({ apiKey: key, maxRetries: 0, timeout: this.timeoutMs })));
    return c;
  }

  async call(req: TransportRequest): Promise<TransportResponse> {
    const key = req.apiKey ?? this.apiKey;
    if (!key) throw new LlmTransportError(`anthropic: ${MISSING_KEY_HINT}`, 401);
    try {
      const effort = NO_EFFORT_MODELS.test(req.model) ? undefined : effortFor(req.reasoningEffort);
      const useFallback = FALLBACK_MODELS.test(req.model);
      // Streamed so a long thinking + output turn cannot hit an HTTP timeout; finalMessage() collects it.
      const res = await this.clientFor(key).beta.messages.stream(
        {
          model: req.model,
          max_tokens: req.maxOutputTokens,
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: req.user }],
          output_config: { format: { type: 'json_schema', schema: req.jsonSchema }, ...(effort ? { effort } : {}) },
          ...(useFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        },
        { signal: req.signal },
      ).finalMessage();

      if (res.stop_reason === 'refusal') {
        throw new LlmTransportError(`anthropic: model refused${res.stop_details?.category ? ` (${res.stop_details.category})` : ''}`, 400);
      }
      if (res.stop_reason === 'max_tokens') {
        throw new LlmTransportError('anthropic: output truncated (stop_reason=max_tokens); raise maxOutputTokens', 400);
      }
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      const cacheRead = res.usage.cache_read_input_tokens ?? 0;
      const cacheWrite = res.usage.cache_creation_input_tokens ?? 0;
      return {
        text,
        model: res.model,
        // input_tokens excludes cached tokens on this API; the adapter expects the total with `cached` as a part of it
        usage: { input: res.usage.input_tokens + cacheRead + cacheWrite, output: res.usage.output_tokens, cached: cacheRead },
      };
    } catch (e) {
      if (e instanceof LlmTransportError) throw e;
      if (e instanceof Anthropic.APIUserAbortError) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (e instanceof Anthropic.APIConnectionError) {
        throw new LlmTransportError(`anthropic transport: ${e.message}`, undefined); // timeouts / connection errors → retryable
      }
      if (e instanceof Anthropic.APIError) {
        const ra = e.headers?.get?.('retry-after');
        const retryAfterMs = ra ? (Number.isFinite(Number(ra)) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now())) : undefined;
        throw new LlmTransportError(`anthropic ${e.status ?? ''}: ${e.message}`, e.status ?? undefined, retryAfterMs);
      }
      const err = e as Error;
      if (err.name === 'AbortError') throw e;
      throw new LlmTransportError(`anthropic transport: ${err.message}`, undefined);
    }
  }
}
