import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContext, type ExtractionContext } from './config/context.js';
import { loadConfig, loadSites, resolvePath } from './config/load.js';
import type { ScraperConfig, SiteInput } from './config/schema.js';
import { PlaywrightFetcher } from './browser/fetcher.js';
import type { Fetcher } from './browser/types.js';
import { Orchestrator } from './core/orchestrator.js';
import { openDb, runMigrations, type DB } from './db/db.js';
import { Repository } from './db/repository.js';
import { createLlm } from './llm/index.js';
import type { LlmProvider, ModelTransport } from './llm/types.js';
import { AuditLogger } from './log/audit.js';
import { createLogger, type Logger } from './log/logger.js';
import { createCredentialProvider, SecretRegistry, type CredentialProvider } from './security/credentials.js';
import { FileSessionStore, type SessionStore } from './security/session-store.js';
import { SkillStore } from './skills/store.js';

export const VERSION: string = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

export interface App {
  config: ScraperConfig;
  db: DB;
  repo: Repository;
  store: SkillStore;
  audit: AuditLogger;
  logger: Logger;
  llm: LlmProvider;
  orchestrator: Orchestrator;
  fetcherHealthy: () => Promise<boolean>;
  apiKey: string;
  /** Scoped keys for other programs: `name:scope:key;...` (SCRAPER_API_KEYS). */
  extraApiKeys: string;
  close(): void;
}

export interface AppOverrides {
  config?: ScraperConfig;
  dbPath?: string;
  logger?: Logger;
  llm?: LlmProvider;
  fetcherFactory?: (config: ScraperConfig) => Fetcher;
  credentials?: CredentialProvider;
  sessionStore?: SessionStore;
  skillsDir?: string;
  fixturesRoot?: string;
  /** Root for downloaded feed files (default: the db's folder, i.e. data/). */
  dataDir?: string;
  contextLoader?: (config: ScraperConfig) => ExtractionContext;
  configLoader?: () => ScraperConfig;
  today?: () => string;
  apiKey?: string;
  extraApiKeys?: string;
  seedSites?: boolean;
  /** Sites to seed instead of config/sites.yaml. */
  sites?: SiteInput[];
  /** Extra/replacement LLM transports keyed by provider (tests use ScriptedTransport). */
  llmTransports?: Record<string, ModelTransport>;
}

/** Wires every component. Used by the server, the CLI and integration tests. */
export function createApp(o: AppOverrides = {}): App {
  const configLoader = o.configLoader ?? (() => loadConfig());
  const config = o.config ?? configLoader();
  const logger = o.logger ?? createLogger({ logDir: resolvePath('logs') });
  const contextLoader = o.contextLoader ?? ((c: ScraperConfig) => loadContext(resolvePath(c.contextFile)));
  contextLoader(config); // fail boot on a bad context (the format is a contract)

  const db = openDb(o.dbPath ?? resolvePath(config.db.path));
  runMigrations(db);
  const repo = new Repository(db);
  if (o.seedSites !== false) {
    for (const s of o.sites ?? loadSites()) if (repo.seedSite(s)) logger.info({ siteId: s.id }, 'seeded site');
  }
  const audit = new AuditLogger(repo);
  const secrets = new SecretRegistry();
  const llm = o.llm ?? createLlm(config, repo, logger, secrets, o.llmTransports);
  const store = new SkillStore(repo, o.skillsDir ?? resolvePath('skills'), audit);
  const fetcherFactory = o.fetcherFactory ?? ((c: ScraperConfig) => new PlaywrightFetcher({
    userAgent: c.userAgent, requestDelayMs: c.budgets.perSiteDefault.requestDelayMs,
  }, logger));
  const orchestrator = new Orchestrator({
    repo, store, llm, audit, logger, secrets,
    credentials: o.credentials ?? createCredentialProvider(audit),
    sessionStore: o.sessionStore ?? new FileSessionStore(resolvePath('data/sessions')),
    loadConfig: o.config && !o.configLoader ? () => o.config! : configLoader,
    loadContext: contextLoader,
    fetcherFactory,
    fixturesRoot: o.fixturesRoot ?? resolvePath(process.env.FIXTURES_DIR ?? 'test/fixtures'),
    dataDir: o.dataDir ?? path.dirname(resolvePath(config.db.path)),
    today: o.today,
  });
  const apiKey = o.apiKey ?? process.env[config.api.apiKeyEnv] ?? '';
  const extraApiKeys = o.extraApiKeys ?? process.env.SCRAPER_API_KEYS ?? '';
  return {
    config, db, repo, store, audit, logger, llm, orchestrator, apiKey, extraApiKeys,
    fetcherHealthy: () => fetcherFactory(config).healthy(),
    close: () => db.close(),
  };
}
