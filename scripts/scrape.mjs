// One command for a full scrape: run every enabled site in the container, then export the CSV to ./data.
//
// Usage: npm run scrape                  live run of all enabled sites + CSV export
//        npm run scrape -- --dry-run     try it without saving anything (no export)
//        npm run scrape -- --site ungm   only the named site(s); repeat --site for more
//        npm run scrape -- --force       ignore the per-site cooldown (sites that finished OK < cooldownHours ago)
//        npm run scrape -- --local       run on this machine (node dist/cli.js with .env), not in the container
// Needs the container up (docker compose up -d), or with --local / no docker installed: a build (npm run build),
// the database in .env's DATABASE_URL, and the service running for the CSV export (node --env-file=.env dist/index.js).
// Flags go after `--`: `npm run scrape --force` is taken by npm itself and never reaches this script.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const argv = process.argv.slice(2);
const args = argv.filter((a) => a !== '--local');
const dryRun = args.includes('--dry-run');
const local = argv.includes('--local') || spawnSync('docker', ['--version'], { stdio: 'ignore' }).error?.code === 'ENOENT';

console.log(`scraping${local ? ' locally' : ''}${dryRun ? ' (dry run, nothing saved)' : ''}...`);
let run;
if (local) {
  if (!existsSync('dist/cli.js')) {
    console.error('dist/cli.js not found: run npm run build first');
    process.exit(1);
  }
  const envFile = existsSync('.env') ? ['--env-file=.env'] : [];
  run = spawnSync(process.execPath, [...envFile, 'dist/cli.js', 'run', ...args], { stdio: 'inherit' });
} else {
  run = spawnSync('docker', ['compose', 'exec', '-T', 'scraper', 'node', 'dist/cli.js', 'run', ...args], { stdio: 'inherit' });
}
if (run.error) {
  console.error(`could not start ${local ? 'node' : 'docker'}: ${run.error.message}`);
  process.exit(1);
}
if (run.status !== 0) {
  console.error(local ? 'run failed (is DATABASE_URL in .env reachable?)' : 'run failed (is the container up? docker compose up -d)');
  process.exit(run.status ?? 1);
}

if (dryRun) {
  console.log('dry run: skipping CSV export');
  process.exit(0);
}
const exp = spawnSync(process.execPath, ['scripts/export-csv.mjs'], { stdio: 'inherit' });
process.exit(exp.status ?? 1);
