import { describe, expect, it } from 'vitest';
import { applyLlmEnv } from '../../src/config/load.js';
import { ConfigError } from '../../src/core/errors.js';
import { AnthropicTransport } from '../../src/llm/anthropic.js';
import { llmApiKey } from '../../src/llm/keys.js';
import { OpenAITransport } from '../../src/llm/openai.js';
import { testConfig } from '../helpers/app.js';

const fresh = () => structuredClone(testConfig());

describe('LLM env overrides', () => {
  it('leaves the YAML tiers alone when nothing is set', () => {
    const c = fresh();
    expect(applyLlmEnv(fresh(), {}).llm).toEqual(c.llm);
  });

  it('LLM_PROVIDER alone switches both tiers to that provider with its default model', () => {
    const c = applyLlmEnv(fresh(), { LLM_PROVIDER: 'anthropic' });
    expect(c.llm.cheap).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(c.llm.smart).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5' });
  });

  it('LLM_MODEL sets the model; per-tier variables win over the shared ones', () => {
    const c = applyLlmEnv(fresh(), {
      LLM_PROVIDER: 'anthropic', LLM_MODEL: 'claude-sonnet-5-5', LLM_CHEAP_MODEL: 'claude-haiku-5-5',
    });
    expect(c.llm.cheap).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(c.llm.smart).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
  });

  it('keeps maxOutputTokens and reasoningEffort from the YAML', () => {
    const before = fresh().llm.smart;
    const c = applyLlmEnv(fresh(), { LLM_SMART_PROVIDER: 'anthropic', LLM_SMART_MODEL: 'claude-opus-5-5' });
    expect(c.llm.smart.maxOutputTokens).toBe(before.maxOutputTokens);
    expect(c.llm.smart.reasoningEffort).toBe(before.reasoningEffort);
  });

  it('rejects an unknown provider', () => {
    expect(() => applyLlmEnv(fresh(), { LLM_PROVIDER: 'gemini' })).toThrow(ConfigError);
  });
});

describe('LLM API key from env', () => {
  it('LLM_API_KEY serves both tiers and any provider', () => {
    expect(llmApiKey('cheap', 'anthropic', { LLM_API_KEY: 'k' })).toBe('k');
    expect(llmApiKey('smart', 'openai', { LLM_API_KEY: 'k' })).toBe('k');
  });

  it('per-tier keys win over LLM_API_KEY', () => {
    const env = { LLM_API_KEY: 'k', LLM_CHEAP_API_KEY: 'cheap-k' };
    expect(llmApiKey('cheap', 'openai', env)).toBe('cheap-k');
    expect(llmApiKey('smart', 'openai', env)).toBe('k');
  });

  it('falls back to OPENAI_API_KEY for openai only', () => {
    expect(llmApiKey('cheap', 'openai', { OPENAI_API_KEY: 'o' })).toBe('o');
    expect(llmApiKey('cheap', 'anthropic', { OPENAI_API_KEY: 'o' })).toBeUndefined();
  });

  it('a missing key is a clear, non-retryable error', async () => {
    const req = { model: 'm', system: 's', user: 'u', jsonSchema: {}, schemaName: 'x', maxOutputTokens: 10 };
    await expect(new OpenAITransport().call(req)).rejects.toMatchObject({ status: 401, message: expect.stringContaining('LLM_API_KEY') });
    await expect(new AnthropicTransport().call(req)).rejects.toMatchObject({ status: 401, message: expect.stringContaining('LLM_API_KEY') });
  });
});
