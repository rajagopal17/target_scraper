import { createApp } from './app.js';
import { loadConfig, resolvePath } from './config/load.js';
import { openDb, runMigrations } from './db/db.js';

/**
 * CLI: migrate | discover --site <id> | run [--site <id>]... [--dry-run] | record --site <id>
 * (`record` = discovery with LLM_MODE=record: saves HTML fixtures and LLM responses for offline tests.)
 */
function args(argv: string[]) {
  const sites: string[] = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--site' && argv[i + 1]) sites.push(argv[++i]);
    else if (argv[i] === '--dry-run') dryRun = true;
  }
  return { sites, dryRun };
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { sites, dryRun } = args(rest);
  if (cmd === 'migrate') {
    const db = openDb(resolvePath(loadConfig().db.path));
    const ran = runMigrations(db);
    console.log(ran.length ? `applied: ${ran.join(', ')}` : 'up to date');
    db.close();
    return;
  }
  if (cmd === 'record') process.env.LLM_MODE = 'record';
  if (!['discover', 'run', 'record'].includes(cmd ?? '')) {
    console.error('usage: cli.js migrate | discover --site <id> | run [--site <id>] [--dry-run] | record --site <id>');
    process.exit(2);
  }
  if ((cmd === 'discover' || cmd === 'record') && sites.length !== 1) {
    console.error(`${cmd} needs exactly one --site <id>`);
    process.exit(2);
  }
  const app = createApp();
  const { runId } = app.orchestrator.startRun({
    trigger: 'cli', siteIds: sites.length ? sites : undefined, dryRun: cmd !== 'run' || dryRun,
    mode: cmd === 'run' ? 'normal' : 'discover',
  });
  console.log(`run ${runId} started`);
  const onSig = () => void app.orchestrator.shutdown(30_000).then(() => process.exit(130));
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  await app.orchestrator.waitForRun(runId);
  console.log(JSON.stringify(app.repo.getRun(runId), null, 2));
  app.close();
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
