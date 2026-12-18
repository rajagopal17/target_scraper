import { readFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { z } from 'zod';
import { ConfigError } from '../core/errors.js';
import {
  ScraperConfigSchema, SitesFileSchema, type BudgetOverrides, type GlobalCaps,
  type ScraperConfig, type SiteBudget, type SiteInput,
} from './schema.js';

export const APP_ROOT = process.env.APP_ROOT ?? process.cwd();

export function resolvePath(p: string): string {
  return path.isAbsolute(p) ? p : path.join(APP_ROOT, p);
}

export function formatZodError(err: z.ZodError, file: string): string {
  const lines = err.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
  return `Invalid configuration in ${file}:\n${lines.join('\n')}`;
}

function readYaml(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`Cannot read ${file}: ${(e as Error).message}`);
  }
  try {
    return yaml.load(text);
  } catch (e) {
    throw new ConfigError(`Invalid YAML in ${file}: ${(e as Error).message}`);
  }
}

export function parseConfig(raw: unknown, file = 'scraper.config.yaml'): ScraperConfig {
  const r = ScraperConfigSchema.safeParse(raw);
  if (!r.success) throw new ConfigError(formatZodError(r.error, file));
  return r.data;
}

export function loadConfig(file = process.env.SCRAPER_CONFIG ?? 'config/scraper.config.yaml'): ScraperConfig {
  const abs = resolvePath(file);
  return applyLlmEnv(parseConfig(readYaml(abs), abs));
}

const LLM_PROVIDERS = ['openai', 'anthropic'] as const;
/** Model used when the provider is switched by env and no model is given. */
export const DEFAULT_MODEL: Record<(typeof LLM_PROVIDERS)[number], string> = {
  openai: 'gpt-5.4-mini',
  anthropic: 'claude-opus-5-5',
};

/**
 * Env overrides for the LLM tiers, so provider and model can change without editing YAML:
 *   LLM_PROVIDER / LLM_MODEL                       both tiers
 *   LLM_CHEAP_PROVIDER / LLM_CHEAP_MODEL           cheap tier only (wins over the above)
 *   LLM_SMART_PROVIDER / LLM_SMART_MODEL           smart tier only
 * A provider switched without a model gets DEFAULT_MODEL for that provider, never the other provider's model.
 */
export function applyLlmEnv(config: ScraperConfig, env: NodeJS.ProcessEnv = process.env): ScraperConfig {
  const val = (k: string) => env[k]?.trim() || undefined;
  for (const tier of ['cheap', 'smart'] as const) {
    const T = tier.toUpperCase();
    const provider = val(`LLM_${T}_PROVIDER`) ?? val('LLM_PROVIDER');
    const model = val(`LLM_${T}_MODEL`) ?? val('LLM_MODEL');
    if (!provider && !model) continue;
    const cfg = { ...config.llm[tier] };
    if (provider) {
      if (!(LLM_PROVIDERS as readonly string[]).includes(provider)) {
        throw new ConfigError(`LLM_PROVIDER / LLM_${T}_PROVIDER must be one of ${LLM_PROVIDERS.join(', ')} (got "${provider}")`);
      }
      if (provider !== cfg.provider) {
        cfg.provider = provider as (typeof LLM_PROVIDERS)[number];
        cfg.model = DEFAULT_MODEL[provider as (typeof LLM_PROVIDERS)[number]];
      }
    }
    if (model) cfg.model = model;
    config.llm[tier] = cfg;
  }
  return config;
}

export function loadSites(file = process.env.SITES_CONFIG ?? 'config/sites.yaml'): SiteInput[] {
  const abs = resolvePath(file);
  const raw = readYaml(abs) ?? [];
  const r = SitesFileSchema.safeParse(raw);
  if (!r.success) throw new ConfigError(formatZodError(r.error, abs));
  const ids = new Set<string>();
  for (const s of r.data) {
    if (ids.has(s.id)) throw new ConfigError(`Duplicate site id ${s.id} in ${abs}`);
    ids.add(s.id);
  }
  return r.data;
}

export interface EffectiveBudget {
  budget: SiteBudget;
  warnings: string[];
}

/**
 * Effective per-site budget = min(perSiteDefault ⊕ site.budgetOverrides ⊕ skill.budget, globalCaps).
 * Values above a global cap are clamped and reported as warnings.
 */
export function effectiveBudget(
  perSiteDefault: SiteBudget,
  caps: GlobalCaps,
  ...overrides: (BudgetOverrides | undefined)[]
): EffectiveBudget {
  const merged: SiteBudget = { ...perSiteDefault };
  for (const o of overrides) if (o) Object.assign(merged, Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)));
  const warnings: string[] = [];
  const clamp = (key: keyof SiteBudget, cap: number) => {
    const v = merged[key] as number;
    if (v > cap) {
      warnings.push(`budget ${String(key)}=${v} exceeds global cap ${cap}; clamped`);
      (merged as Record<string, unknown>)[key] = cap;
    }
  };
  clamp('listingPages', caps.listingPages);
  clamp('detailPages', caps.detailPages);
  clamp('navRetries', caps.navRetries);
  clamp('loginAttempts', caps.loginAttempts);
  clamp('llmCalls', caps.llmCalls);
  clamp('llmTokens', caps.llmTokensPerSite);
  clamp('wallClockSec', caps.wallClockSecPerRun);
  clamp('selfHealAttempts', 1); // DESIGN §6: global hard cap 1
  return { budget: merged, warnings };
}
