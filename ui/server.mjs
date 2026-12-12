// target_scraper UI addon. Optional: the scraper runs exactly as before without it.
// Start: npm --prefix ui start   ->   http://127.0.0.1:8095
import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadEnv, DATA_DIR } from './lib/paths.mjs';

loadEnv();
const { listDatasets, loadDataset } = await import('./lib/dataset.mjs');
const { logBus, recentEntries, startFollowing } = await import('./lib/logs.mjs');
const { runStatus, startRun } = await import('./lib/runner.mjs');
const { selectProjects, estimate, costUsd, llmAvailable, MODEL, MAX_ROWS } = await import('./lib/select.mjs');
const { allowedHosts, hostGuard, originGuard, tokenGuard, securityHeaders, assertSafeBinding, isLoopbackHost } = await import('./lib/security.mjs');
const { createBudget } = await import('./lib/budget.mjs');

const port = Number(process.env.UI_PORT ?? 8095);
const host = process.env.UI_HOST ?? '127.0.0.1'; // local only by default: this page can start paid runs and shows logs
const token = process.env.UI_TOKEN?.trim() || '';
const MAX_SSE_CLIENTS = 20;

try {
  assertSafeBinding(host, token);
  if (token && token.length < 24) throw new Error('UI_TOKEN is too short; use at least 24 random characters');
} catch (e) { console.error(e.message); process.exit(1); }

const hosts = allowedHosts(port, process.env.UI_ALLOWED_HOSTS);
if (!isLoopbackHost(host) && host !== '0.0.0.0' && host !== '::') hosts.add(`${host.includes(':') ? `[${host}]` : host}:${port}`.toLowerCase());

let budget;
try {
  budget = createBudget({ file: join(DATA_DIR, 'ui-llm-spend.json'), dailyUsd: Number(process.env.UI_LLM_DAILY_USD ?? 2) });
} catch (e) { console.error(e.message); process.exit(1); }

const app = express();
app.disable('x-powered-by');
app.use(securityHeaders());
app.use(hostGuard(hosts));
app.use(tokenGuard(token));
app.use(originGuard(hosts));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), 'public')));

app.get('/api/config', (_req, res) => res.json({ llm: { available: llmAvailable(), model: MODEL, maxRows: MAX_ROWS, budget: budget.status() } }));
app.get('/api/datasets', (_req, res) => res.json(listDatasets()));
app.get('/api/projects', (req, res) => res.json(loadDataset(req.query.file || undefined)));

/** Scope is sent as ids; the server re-reads the rows itself so only the real CSV text reaches the model. */
function scope(body) {
  const { file, ids } = body ?? {};
  if (!Array.isArray(ids)) throw Object.assign(new Error('ids must be an array'), { status: 400 });
  if (file !== undefined && typeof file !== 'string') throw Object.assign(new Error('file must be a string'), { status: 400 });
  const want = new Set(ids.map(Number));
  return loadDataset(file || undefined).projects.filter((p) => want.has(p.id));
}
app.post('/api/select/estimate', (req, res) => res.json({ ...estimate(scope(req.body)), budget: budget.status() }));
app.post('/api/select', async (req, res) => {
  const need = String(req.body?.prompt ?? '').trim();
  if (!need) return res.status(400).json({ error: 'prompt is empty' });
  if (need.length > 2000) return res.status(400).json({ error: 'prompt is longer than 2000 characters' });
  const projects = scope(req.body);
  const ticket = budget.reserve(estimate(projects).budgetUsd);
  try {
    const result = await selectProjects(need, projects);
    ticket.commit(costUsd(result.usage.input, result.usage.output));
    res.json({ ...result, budget: budget.status() });
  } catch (e) {
    if (e.usage) ticket.commit(costUsd(e.usage.input, e.usage.output));
    throw e;
  } finally { ticket.release(); }
});

app.get('/api/runs', (_req, res) => res.json(runStatus()));
app.post('/api/runs', (req, res) => {
  const { dryRun = true, force = false, sites = [] } = req.body ?? {};
  if (!Array.isArray(sites) || sites.length > 50 || sites.some((s) => typeof s !== 'string')) {
    return res.status(400).json({ error: 'sites must be an array of up to 50 site ids' });
  }
  res.status(202).json(startRun({ dryRun: dryRun !== false, force: force === true, sites }));
});

// Server-sent events: recent history first, then live entries (scraper log files + UI runs + LLM calls).
let sseClients = 0;
app.get('/api/logs/stream', (req, res) => {
  if (sseClients >= MAX_SSE_CLIENTS) return res.status(503).json({ error: 'too many open log views; close some tabs' });
  sseClients++;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(`event: history\ndata: ${JSON.stringify(recentEntries())}\n\n`);
  const onEntry = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  logBus.on('entry', onEntry);
  req.on('close', () => { sseClients--; clearInterval(ping); logBus.off('entry', onEntry); });
});

app.use((err, _req, res, _next) => {
  const status = err.status ?? err.statusCode ?? 500;
  if (status >= 500 && !err.status) console.error(err); // unexpected: full detail to the console only
  res.status(status).json({ error: status >= 500 && !err.status ? 'internal error' : err.message });
});

startFollowing();
app.listen(port, host, (err) => {
  if (err) {
    console.error(`cannot listen on ${host}:${port}: ${err.message}${err.code === 'EADDRINUSE' ? ' (set UI_PORT to another port)' : ''}`);
    process.exit(1);
  }
  const shown = isLoopbackHost(host) || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  console.log(`target_scraper UI on http://${shown}:${port}${token ? `/?token=${encodeURIComponent(token)}` : ''}`);
  if (token) console.log('Open the link above once per browser; it signs you in with a cookie.');
});
