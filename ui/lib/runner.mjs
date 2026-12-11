// Starts the existing `scripts/scrape.mjs` (docker run + CSV export), one run at a time, streaming its output to the logs.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from './paths.mjs';
import { recordRunLine } from './logs.mjs';

let current = null; // { startedAt, args, child }
let last = null;    // { startedAt, finishedAt, args, exitCode }

export function runStatus() {
  return { running: !!current, current: current && { startedAt: current.startedAt, args: current.args }, last };
}

/**
 * Splits a byte stream into log lines. A pretty-printed JSON block (the CLI's final run summary spans many lines)
 * becomes one `run summary` entry instead of one entry per brace.
 */
export function lineGrouper(onLine) {
  let buf = '', block = null, depth = 0;
  const flush = () => {
    const text = block.join('\n');
    block = null;
    try { onLine(JSON.stringify({ level: 30, time: Date.now(), msg: 'run summary', summary: JSON.parse(text) })); }
    catch { onLine(text); }
  };
  const take = (l) => {
    const t = l.trim();
    if (!t) return;
    if (!block && (t === '{' || t === '[')) { block = []; depth = 0; }
    if (!block) return onLine(l);
    block.push(l);
    for (const c of t) depth += c === '{' || c === '[' ? 1 : c === '}' || c === ']' ? -1 : 0;
    if (depth <= 0 || block.length >= 500) flush();
  };
  return {
    push: (chunk) => { const lines = (buf + chunk).split(/\r?\n/); buf = lines.pop() ?? ''; lines.forEach(take); },
    end: () => { take(buf); buf = ''; if (block) flush(); },
  };
}

/** @param {{ dryRun?: boolean, force?: boolean, sites?: string[] }} opts */
export function startRun({ dryRun = true, force = false, sites = [] } = {}) {
  if (current) throw Object.assign(new Error('a run is already in progress'), { status: 409 });
  const bad = sites.find((s) => !/^[a-z0-9_]+$/.test(s));
  if (bad) throw Object.assign(new Error(`invalid site id: ${bad}`), { status: 400 });

  const args = [...(dryRun ? ['--dry-run'] : []), ...(force ? ['--force'] : []), ...sites.flatMap((s) => ['--site', s])];
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'scrape.mjs'), ...args], { cwd: ROOT, windowsHide: true });
  current = { startedAt: new Date().toISOString(), args, child };
  recordRunLine(`UI started: npm run scrape${args.length ? ' -- ' + args.join(' ') : ''}`, 'stdout');

  for (const [stream, src] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    const g = lineGrouper((l) => recordRunLine(l, stream));
    src.setEncoding('utf8');
    src.on('data', g.push);
    src.on('end', g.end);
  }
  const finish = (exitCode) => {
    if (!current) return;
    last = { startedAt: current.startedAt, finishedAt: new Date().toISOString(), args, exitCode };
    current = null;
    recordRunLine(`UI run finished with exit code ${exitCode}`, exitCode === 0 ? 'stdout' : 'stderr');
  };
  child.on('error', (e) => { recordRunLine(`could not start run: ${e.message}`, 'stderr'); finish(-1); });
  child.on('close', (code) => finish(code ?? -1));
  return runStatus();
}
