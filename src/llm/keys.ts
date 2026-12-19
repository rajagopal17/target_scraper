import type { Tier } from './types.js';

/**
 * The API key for a tier's provider, read from env at call time (never stored in the config object, so it cannot
 * reach logs or API responses): LLM_CHEAP_API_KEY / LLM_SMART_API_KEY, else LLM_API_KEY.
 * Older setups that only have OPENAI_API_KEY keep working for openai.
 * Use the per-tier keys when the two tiers use different providers.
 */
export function llmApiKey(tier: Tier, provider: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const val = (k: string) => env[k]?.trim() || undefined;
  return val(`LLM_${tier.toUpperCase()}_API_KEY`) ?? val('LLM_API_KEY') ?? (provider === 'openai' ? val('OPENAI_API_KEY') : undefined);
}

export const MISSING_KEY_HINT = 'no API key: set LLM_API_KEY in .env (or LLM_CHEAP_API_KEY / LLM_SMART_API_KEY per tier)';
