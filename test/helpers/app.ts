import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type App } from '../../src/app.js';
import { loadContext } from '../../src/config/context.js';
import { loadConfig } from '../../src/config/load.js';
import { dropSchema, openDb, runMigrations } from '../../src/db/db.js';
import { Repository } from '../../src/db/repository.js';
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
  approveSkillFile(siteId: string, file: string): Promise<number>;
}

/** Postgres for tests: docker compose's postgres-test, or any URL in TEST_DATABASE_URL. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set; run the suite with `docker compose --profile test run --rm test`');
  return url;
}

/** A schema name nobody else uses; each test app lives in its own and drops it on close. */
export const testSchema = () => `t_${randomBytes(6).toString('hex')}`;

const open: (() => Promise<void>)[] = [];
/** Closes every app/repo opened since the last call (test/setup.ts runs it after each test). */
export async function closeTestResources(): Promise<void> {
  const all = open.splice(0);
  for (const c of all.reverse()) await c().catch(() => undefined);
}

/** A bare migrated repository in its own schema (unit tests). */
export async function testRepo(): Promise<Repository> {
  const db = await openDb(testDatabaseUrl(), { schema: testSchema(), max: 4 });
  open.push(async () => { await dropSchema(db).catch(() => undefined); await db.close(); });
  await runMigrations(db);
  return Repository.fromDb(db);
}

export async function makeTestApp(o: TestAppOptions = {}): Promise<TestApp> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tscraper-'));
  const config = o.config ?? testConfig();
  const transport = new ScriptedTransport(o.respond ?? scriptedResponder, 'openai');
  const fetcher = o.fetcher ?? new FakeFetcher(o.pages ?? {});
  const app = await createApp({
    config,
    databaseUrl: testDatabaseUrl(),
    dbSchema: testSchema(),
    dropSchemaOnClose: true,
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
  open.push(async () => {
    await app.orchestrator.shutdown(5_000).catch(() => undefined);
    await app.close();
  });
  const approveSkillFile = async (siteId: string, file: string): Promise<number> => {
    const skill = parseSkillYaml(fixture(file));
    const v = await app.store.saveDraft(siteId, skill, 'manual', null);
    await app.store.approve(siteId, v, 'tester');
    return v;
  };
  return Object.assign(app, { transport, fetcher, tmp, approveSkillFile });
}

export async function runAndWait(app: App, opts: Parameters<App['orchestrator']['startRun']>[0]) {
  const { runId } = await app.orchestrator.startRun(opts);
  await app.orchestrator.waitForRun(runId);
  return (await app.repo.getRun(runId))!;
}
