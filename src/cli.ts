import { createApp } from './app.js';
import { loadConfig, resolvePath } from './config/load.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { openDb, runMigrations } from './db/db.js';
import { migrateSqlite } from './db/migrate-sqlite.js';
import { parseSkillYaml } from './skills/schema.js';

/**
 * CLI: migrate | migrate-sqlite [--file data/projects.db] | discover --site <id> | run [--site <id>]... [--dry-run] | record --site <id>
 *      | import-skill --site <id> --file <yaml>  (hand-edited recipe → new draft version; approve it via the API)
 * (`record` = discovery with LLM_MODE=record: saves HTML fixtures and LLM responses for offline tests.)
 */
function args(argv: string[]) {
  const sites: string[] = [];
  let dryRun = false;
  let file: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--site' && argv[i + 1]) sites.push(argv[++i]);
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--file' && argv[i + 1]) file = argv[++i];
    else if (argv[i] === '--force') force = true;
  }
  return { sites, dryRun, file, force };
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { sites, dryRun, file, force } = args(rest);
  if (cmd === 'migrate' || cmd === 'migrate-sqlite') {
    const config = loadConfig();
    const db = await openDb(process.env[config.db.urlEnv] ?? '', { schema: config.db.schema, max: 2 });
    try {
      const ran = await runMigrations(db);
      console.log(ran.length ? `applied: ${ran.join(', ')}` : 'schema up to date');
      if (cmd === 'migrate-sqlite') {
        const from = resolvePath(file ?? 'data/projects.db');
        console.log(`copying ${from} into Postgres (the SQLite file is opened read-only)`);
        const r = await migrateSqlite(db, from, resolvePath(path.join(config.dataDir, 'sessions')), (m) => console.log(`  ${m}`));
        const total = Object.values(r.tables).reduce((n, t) => n + t.postgres, 0);
        console.log(`done: ${total} rows in ${Object.keys(r.tables).length} tables, ${r.sessions} session(s); counts verified`);
      }
    } finally {
      await db.close();
    }
    return;
  }
  if (cmd === 'import-skill') {
    if (sites.length !== 1 || !file) { console.error('import-skill needs --site <id> --file <yaml>'); process.exit(2); }
    const app = await createApp();
    const skill = parseSkillYaml(readFileSync(file, 'utf8'));
    const v = await app.store.saveDraft(sites[0], { ...skill, site_id: sites[0] }, 'manual', null, { notes: `imported from ${file}` });
    console.log(`saved draft ${sites[0]} v${v}; review GET /api/v1/skills/${sites[0]}/${v}, then POST .../${v}/approve`);
    await app.close();
    return;
  }
  if (cmd === 'record') process.env.LLM_MODE = 'record';
  if (!['discover', 'run', 'record'].includes(cmd ?? '')) {
    console.error('usage: cli.js migrate | migrate-sqlite [--file <db>] | discover --site <id> | run [--site <id>] [--dry-run] [--force] | record --site <id>');
    process.exit(2);
  }
  if ((cmd === 'discover' || cmd === 'record') && sites.length !== 1) {
    console.error(`${cmd} needs exactly one --site <id>`);
    process.exit(2);
  }
  const app = await createApp();
  const { runId } = await app.orchestrator.startRun({
    trigger: 'cli', siteIds: sites.length ? sites : undefined, dryRun: cmd !== 'run' || dryRun,
    mode: cmd === 'run' ? 'normal' : 'discover', force,
  });
  console.log(`run ${runId} started`);
  const onSig = () => void app.orchestrator.shutdown(30_000).then(() => process.exit(130));
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  await app.orchestrator.waitForRun(runId);
  console.log(JSON.stringify(await app.repo.getRun(runId), null, 2));
  await app.close();
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
