import OpenAI from 'openai';
import { LlmTransportError } from '../core/errors.js';
import { MISSING_KEY_HINT } from './keys.js';
import type { ModelTransport, TransportRequest, TransportResponse } from './types.js';

/** OpenAI Structured Outputs (`response_format: json_schema`, strict). Static system content first for prompt caching. */
export class OpenAITransport implements ModelTransport {
  readonly provider = 'openai';
  private readonly clients = new Map<string, OpenAI>();

  /** `apiKey`: used when a request carries none (tests, scripts); normally the key comes per call from llm/keys.ts. */
  constructor(private readonly apiKey?: string, private readonly timeoutMs = 120_000) {}

  private clientFor(key: string): OpenAI {
    let c = this.clients.get(key);
    if (!c) this.clients.set(key, (c = new OpenAI({ apiKey: key, maxRetries: 0, timeout: this.timeoutMs })));
    return c;
  }

  async call(req: TransportRequest): Promise<TransportResponse> {
    const key = req.apiKey ?? this.apiKey;
    if (!key) throw new LlmTransportError(`openai: ${MISSING_KEY_HINT}`, 401);
    try {
      const res = await this.clientFor(key).chat.completions.create(
        {
          model: req.model,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: req.schemaName, schema: req.jsonSchema, strict: true },
          },
          max_completion_tokens: req.maxOutputTokens,
          ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort as 'low' } : {}),
        },
        { signal: req.signal },
      );
      const choice = res.choices[0];
      const text = choice?.message?.content ?? '';
      if (!text && choice?.finish_reason === 'length') {
        throw new LlmTransportError('openai: output truncated (finish_reason=length); raise maxOutputTokens', 400);
      }
      if (choice?.message && 'refusal' in choice.message && choice.message.refusal) {
        throw new LlmTransportError(`model refused: ${choice.message.refusal}`, 400);
      }
      return {
        text,
        model: res.model,
        usage: {
          input: res.usage?.prompt_tokens ?? 0,
          output: res.usage?.completion_tokens ?? 0,
          cached: res.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        },
      };
    } catch (e) {
      if (e instanceof LlmTransportError) throw e;
      if (e instanceof OpenAI.APIError) {
        const ra = e.headers?.['retry-after'];
        const retryAfterMs = ra ? (Number.isFinite(Number(ra)) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now())) : undefined;
        throw new LlmTransportError(`openai ${e.status ?? ''}: ${e.message}`, e.status ?? undefined, retryAfterMs);
      }
      const err = e as Error;
      if (err.name === 'AbortError') throw e;
      // timeouts / connection errors → retryable
      throw new LlmTransportError(`openai transport: ${err.message}`, undefined);
    }
  }
}
