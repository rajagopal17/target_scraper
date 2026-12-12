import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type App } from '../../src/app.js';
import { loadContext } from '../../src/config/context.js';
import { loadConfig } from '../../src/config/load.js';
import type { ScraperConfig, SiteInput } from '../../src/config/schema.js';
import { ScriptedTransport } from '../../src/llm/adapter.js';
import { silentLogger } from '../../src/log/logger.js';
import type { CredentialProvider } from '../../src/security/credentials.js';
import type { SessionStore } from '../../src/security/session-store.js';
import { parseSkillYaml } from '../../src/skills/schema.js';
import { FakeFetcher, type FakePage } from './fake-session.js';
import { scriptedResponder } from './llm.js';

export const TODAY = '2026-12-01';
export const FIX = path.resolve('test/fixtures/synthetic');
export const fixture = (rel: string) => readFileSync(path.join(FIX, rel), 'utf8');

export function testConfig(patch: (c: ScraperConfig) => void = () => undefined): ScraperConfig {
  const c = loadConfig('config/scraper.config.yaml');
  c.budgets.perSiteDefault.requestDelayMs = [0, 0];
  c.cooldownHours = 0; // tests run sites back to back; cooldown tests turn it on explicitly
  patch(c);
  return c;
}

export const ADB_SITE: SiteInput = {
  id: 'adb_cms', name: 'ADB CMS', entryUrl: 'https://cms.adb.org', auth: 'none', attachments: false, enabled: true,
  hint: 'Consulting Opportunities',
};
export const UNW_SITE: SiteInput = {
  id: 'unwomen_pi', name: 'UN Women', entryUrl: 'https://www.unwomen.org/en/about-us/programme-implementation#current',
  auth: 'none', attachments: true, enabled: true,
};

export function adbPages(): Record<string, FakePage> {
  const pages: Record<string, FakePage> = {
    'https://cms.adb.org/consulting?page=1': fixture('adb_cms/listing_p1.html'),
    'https://cms.adb.org/consulting?page=2': fixture('adb_cms/listing_p2.html'),
  };
  for (const n of [12345, 12346, 12347, 12348, 12349, 12350, 12351]) pages[`https://cms.adb.org/notice/${n}`] = fixture(`adb_cms/notice_${n}.html`);
  return pages;
}

export interface TestAppOptions {
  pages?: Record<string, FakePage>;
  sites?: SiteInput[];
  respond?: (req: { schemaName: string; system: string; user: string }) => unknown;
  config?: ScraperConfig;
  credentials?: CredentialProvider;
  sessionStore?: SessionStore;
  apiKey?: string;
  extraApiKeys?: string;
  fetcher?: FakeFetcher;
}

export interface TestApp extends App {
  transport: ScriptedTransport;
  fetcher: FakeFetcher;
  tmp: string;
  approveSkillFile(siteId: string, file: string): number;
}

export function makeTestApp(o: TestAppOptions = {}): TestApp {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tscraper-'));
  const config = o.config ?? testConfig();
  const transport = new ScriptedTransport(o.respond ?? scriptedResponder, 'openai');
  const fetcher = o.fetcher ?? new FakeFetcher(o.pages ?? {});
  const app = createApp({
    config,
    dbPath: ':memory:',
    logger: silentLogger(),
    llmTransports: { openai: transport },
    fetcherFactory: () => fetcher,
    skillsDir: path.join(tmp, 'skills'),
    fixturesRoot: path.join(tmp, 'fixtures'),
    dataDir: path.join(tmp, 'data'),
    contextLoader: () => loadContext('extractor_context.md'),
    today: () => TODAY,
    sites: o.sites ?? [ADB_SITE, UNW_SITE],
    apiKey: o.apiKey ?? 'test-key',
    extraApiKeys: o.extraApiKeys ?? '',
    credentials: o.credentials,
    sessionStore: o.sessionStore ?? { load: async () => null, save: async () => undefined, clear: async () => undefined },
  });
  const approveSkillFile = (siteId: string, file: string): number => {
    const skill = parseSkillYaml(fixture(file));
    const v = app.store.saveDraft(siteId, skill, 'manual', null);
    app.store.approve(siteId, v, 'tester');
    return v;
  };
  return Object.assign(app, { transport, fetcher, tmp, approveSkillFile });
}

export async function runAndWait(app: App, opts: Parameters<App['orchestrator']['startRun']>[0]) {
  const { runId } = app.orchestrator.startRun(opts);
  await app.orchestrator.waitForRun(runId);
  return app.repo.getRun(runId)!;
}
