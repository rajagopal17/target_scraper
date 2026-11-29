import type { ScraperConfig } from '../config/schema.js';
import type { Repository } from '../db/repository.js';
import type { Logger } from '../log/logger.js';
import type { SecretRegistry } from '../security/credentials.js';
import { LlmService, type LlmMode } from './adapter.js';
import { OpenAITransport } from './openai.js';
import type { ModelTransport } from './types.js';

export * from './types.js';
export { LlmService, ScriptedTransport, toStrictJsonSchema } from './adapter.js';

/** Factory: picks transports by `llm.<tier>.provider`. Adding Anthropic later only touches src/llm/. */
export function createLlm(config: ScraperConfig, repo: Repository, logger: Logger, secrets?: SecretRegistry,
  extraTransports: Record<string, ModelTransport> = {}): LlmService {
  const transports: Record<string, ModelTransport> = { ...extraTransports };
  const providers = new Set([config.llm.cheap.provider, config.llm.smart.provider]);
  if (providers.has('openai') && !transports.openai) transports.openai = new OpenAITransport();
  if (providers.has('anthropic') && !transports.anthropic) {
    logger.warn('anthropic provider configured but not implemented yet; calls will fail');
  }
  return new LlmService({ config, transports, repo, logger, secrets, mode: (process.env.LLM_MODE as LlmMode) || 'live' });
}
