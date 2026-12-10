// One command for a full scrape: run every enabled site in the container, then export the CSV to ./data.
//
// Usage: npm run scrape                  live run of all enabled sites + CSV export
//        npm run scrape -- --dry-run     try it without saving anything (no export)
//        npm run scrape -- --site ungm   only the named site(s); repeat --site for more
//        npm run scrape -- --force       ignore the per-site cooldown (sites that finished OK < cooldownHours ago)
// Needs the container up: docker compose up -d
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

console.log(`scraping${dryRun ? ' (dry run, nothing saved)' : ''}...`);
const run = spawnSync('docker', ['compose', 'exec', '-T', 'scraper', 'node', 'dist/cli.js', 'run', ...args], { stdio: 'inherit' });
if (run.error) {
  console.error(`could not start docker: ${run.error.message}`);
  process.exit(1);
}
if (run.status !== 0) {
  console.error('run failed (is the container up? docker compose up -d)');
  process.exit(run.status ?? 1);
}

if (dryRun) {
  console.log('dry run: skipping CSV export');
  process.exit(0);
}
const exp = spawnSync(process.execPath, ['scripts/export-csv.mjs'], { stdio: 'inherit' });
process.exit(exp.status ?? 1);
