/**
 * The topics container: `node dist/topics/main.js daemon | refit | assign`.
 *
 * Runs apart from the scraper (its own container, memory and CPU limits), so a crash or a slow job here cannot
 * reach the scraper API or a scraper run. It waits until no scraper run is going, takes no part in the run lock,
 * reads `projects` and writes only the topic_* tables. TOPICS_ENABLED=false (or topics.enabled: false) makes it
 * do nothing.
 */
import path from 'node:path';
import { DateTime } from 'luxon';
import cron from 'node-cron';
import { createApp, type App } from '../app.js';
import { resolvePath } from '../config/load.js';
import { topicsEnabled } from './api.js';
import { transformersEmbedder } from './embed.js';
import { runTopicJob, type TopicJobKind } from './job.js';
import { TopicNamer } from './naming.js';
import { runTopicMigrations, TopicStore } from './store.js';

const WAIT_STEP_MS = 10 * 60_000;
const WAIT_MAX_MS = 6 * 3_600_000;

async function scrapeRunning(app: App): Promise<boolean> {
  const r = await app.db.pool.query<{ n: number }>(`SELECT COUNT(*) AS n FROM runs WHERE status = 'running'`);
  return (r.rows[0]?.n ?? 0) > 0;
}

/** Waits (up to 6 hours) for any scraper run to finish, so topics never compete with one. */
async function waitForQuiet(app: App): Promise<boolean> {
  const until = Date.now() + WAIT_MAX_MS;
  while (await scrapeRunning(app)) {
    if (Date.now() > until) return false;
    app.logger.info('topics: a scraper run is going; waiting');
    await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
  }
  return true;
}

function jobDeps(app: App) {
  const t = app.config.topics;
  return {
    db: app.db,
    logger: app.logger,
    minTopicSize: t.minTopicSize,
    embedder: transformersEmbedder(t.model, resolvePath(path.join(app.config.dataDir, 'models'))),
    namer: new TopicNamer({ llm: app.llm, repo: app.repo, dailyUsd: t.dailyUsd }),
  };
}

async function runOnce(app: App, kind: TopicJobKind): Promise<void> {
  if (!(await waitForQuiet(app))) { app.logger.warn({ kind }, 'topics job skipped: a scraper run is still going after 6 hours'); return; }
  const r = await runTopicJob(jobDeps(app), kind);
  if (r === null) app.logger.info({ kind }, 'topics job skipped: another topics job is running');
}

/** Monday (by default, in the scraper's timezone): re-fit. Other days: assign new calls. */
function kindForToday(app: App): TopicJobKind {
  const weekday = DateTime.now().setZone(app.config.timezone).weekday % 7; // luxon 1..7 (Mon..Sun) → 1..6, 0 = Sunday
  return weekday === app.config.topics.refitWeekday ? 'refit' : 'assign';
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'daemon';
  if (!['daemon', 'refit', 'assign'].includes(cmd)) {
    console.error('usage: node dist/topics/main.js daemon | refit | assign');
    process.exit(2);
  }
  const app = await createApp({ seedSites: false });
  if (!topicsEnabled(app)) {
    app.logger.info('topics are off (TOPICS_ENABLED=false or topics.enabled: false); doing nothing');
    if (cmd !== 'daemon') { await app.close(); return; }
    setInterval(() => undefined, 3_600_000); // stay up quietly, so the container does not restart in a loop
    return;
  }
  await runTopicMigrations(app.db);

  if (cmd !== 'daemon') {
    await runOnce(app, cmd as TopicJobKind);
    await app.close();
    return;
  }

  const t = app.config.topics;
  if (!cron.validate(t.schedule)) throw new Error(`invalid topics.schedule: ${t.schedule}`);
  let busy = false;
  const tick = async (kind: TopicJobKind) => {
    if (busy) return;
    busy = true;
    try { await runOnce(app, kind); } catch { /* recorded in topic_runs and logged; the last good topics stay */ } finally { busy = false; }
  };
  const task = cron.schedule(t.schedule, () => void tick(kindForToday(app)), { timezone: app.config.timezone });
  app.logger.info({ schedule: t.schedule, refitWeekday: t.refitWeekday }, 'topics scheduler started');
  // First install: group straight away rather than waiting for the next Monday.
  if (!(await new TopicStore(app.db.pool).activeTopics()).length) void tick('refit');

  const stop = async () => { task.stop(); await app.close(); process.exit(0); };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((e) => {
  console.error(`topics failed: ${(e as Error).message}`);
  process.exit(1);
});
