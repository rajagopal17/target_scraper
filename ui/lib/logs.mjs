// Reads the scraper's pino JSON log files (logs/scraper-YYYY-MM-DD.log) and follows the newest one.
// Also carries the output of runs started from the UI, so every log line reaches one stream.
import { EventEmitter } from 'node:events';
import { openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LOGS_DIR } from './paths.mjs';

const LEVELS = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const HIDDEN = new Set(['level', 'time', 'pid', 'hostname', 'msg', 'siteId', 'runId']);

export const logBus = new EventEmitter();
logBus.setMaxListeners(100);

let seq = 0;
const history = []; // ring buffer of recent entries
const MAX_HISTORY = 2000;

function push(entry) {
  entry.seq = ++seq;
  history.push(entry);
  if (history.length > MAX_HISTORY) history.shift();
  logBus.emit('entry', entry);
}

/** Turns one log line into { time, level, site, runId, msg, details, source }. Non-JSON lines are kept verbatim. */
export function parseLine(line, source = 'scraper') {
  try {
    const j = JSON.parse(line);
    const details = Object.fromEntries(Object.entries(j).filter(([k]) => !HIDDEN.has(k)));
    return {
      time: j.time ? new Date(j.time).toISOString() : new Date().toISOString(),
      level: LEVELS[j.level] ?? String(j.level ?? 'info'),
      site: j.siteId ?? null,
      runId: j.runId ?? null,
      msg: j.msg ?? '',
      details: Object.keys(details).length ? details : null,
      source,
    };
  } catch {
    return { time: new Date().toISOString(), level: /error|fail/i.test(line) ? 'error' : 'info', site: null, runId: null, msg: line, details: null, source };
  }
}

export function recordRunLine(line, stream) {
  const e = parseLine(line, 'ui-run');
  if (stream === 'stderr' && e.level === 'info') e.level = 'warn';
  push(e);
}

export function recentEntries() { return history.slice(); }

// ---- file follower -------------------------------------------------------------------------------
const offsets = new Map(); // file -> bytes read
let partial = '';

function logFiles() {
  try { return readdirSync(LOGS_DIR).filter((n) => n.endsWith('.log')).sort(); } catch { return []; }
}

function readNew(name) {
  const path = join(LOGS_DIR, name);
  const size = statSync(path).size;
  let from = offsets.get(name) ?? 0;
  if (size < from) from = 0; // truncated/rotated
  if (size === from) return;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    offsets.set(name, size);
    const lines = (partial + buf.toString('utf8')).split(/\r?\n/);
    partial = lines.pop() ?? '';
    for (const l of lines) if (l.trim()) push(parseLine(l));
  } finally { closeSync(fd); }
}

/** Loads the last `files` log files into history, then polls for appended lines. */
export function startFollowing({ files = 3, intervalMs = 1500 } = {}) {
  for (const name of logFiles().slice(-files)) { partial = ''; readNew(name); }
  setInterval(() => {
    const names = logFiles();
    const newest = names.at(-1);
    if (!newest) return;
    if (!offsets.has(newest)) partial = '';
    try { readNew(newest); } catch { /* file busy; retry next tick */ }
  }, intervalMs).unref();
}
