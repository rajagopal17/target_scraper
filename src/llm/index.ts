import type { ScraperConfig } from '../config/schema.js';
import type { Repository } from '../db/repository.js';
import type { Logger } from '../log/logger.js';
import type { SecretRegistry } from '../security/credentials.js';
import { LlmService, type LlmMode } from './adapter.js';
import { AnthropicTransport } from './anthropic.js';
import { OpenAITransport } from './openai.js';
import type { ModelTransport } from './types.js';

export * from './types.js';
export { LlmService, ScriptedTransport, toStrictJsonSchema } from './adapter.js';

/**
 * Factory: one transport per provider, keyed by `llm.<tier>.provider`. Both are always registered (clients are built
 * on first use), so a config reload or LLM_PROVIDER change can switch provider without a restart.
 */
export function createLlm(config: ScraperConfig, repo: Repository, logger: Logger, secrets?: SecretRegistry,
  extraTransports: Record<string, ModelTransport> = {}): LlmService {
  const transports: Record<string, ModelTransport> = {
    openai: new OpenAITransport(),
    anthropic: new AnthropicTransport(),
    ...extraTransports,
  };
  for (const tier of ['cheap', 'smart'] as const) {
    const { provider, model } = config.llm[tier];
    logger.info({ tier, provider, model }, 'llm tier');
  }
  return new LlmService({ config, transports, repo, logger, secrets, mode: (process.env.LLM_MODE as LlmMode) || 'live' });
}
