// target_scraper UI addon. Optional: the scraper runs exactly as before without it.
// Start: npm --prefix ui start   ->   http://127.0.0.1:8095
import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadEnv } from './lib/paths.mjs';

loadEnv();
const { listDatasets, loadDataset } = await import('./lib/dataset.mjs');
const { logBus, recentEntries, startFollowing } = await import('./lib/logs.mjs');
const { runStatus, startRun } = await import('./lib/runner.mjs');
const { selectProjects, estimate, llmAvailable, MODEL, MAX_ROWS } = await import('./lib/select.mjs');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), 'public')));

app.get('/api/config', (_req, res) => res.json({ llm: { available: llmAvailable(), model: MODEL, maxRows: MAX_ROWS } }));
app.get('/api/datasets', (_req, res) => res.json(listDatasets()));
app.get('/api/projects', (req, res) => res.json(loadDataset(req.query.file || undefined)));

/** Scope is sent as ids; the server re-reads the rows itself so only the real CSV text reaches the model. */
function scope(body) {
  const { file, ids } = body ?? {};
  if (!Array.isArray(ids)) throw Object.assign(new Error('ids must be an array'), { status: 400 });
  const want = new Set(ids.map(Number));
  return loadDataset(file || undefined).projects.filter((p) => want.has(p.id));
}
app.post('/api/select/estimate', (req, res) => res.json(estimate(scope(req.body))));
app.post('/api/select', async (req, res) => {
  const need = String(req.body?.prompt ?? '').trim();
  if (!need) return res.status(400).json({ error: 'prompt is empty' });
  if (need.length > 2000) return res.status(400).json({ error: 'prompt is longer than 2000 characters' });
  res.json(await selectProjects(need, scope(req.body)));
});

app.get('/api/runs', (_req, res) => res.json(runStatus()));
app.post('/api/runs', (req, res) => {
  const { dryRun = true, force = false, sites = [] } = req.body ?? {};
  res.status(202).json(startRun({ dryRun: dryRun !== false, force: force === true, sites: Array.isArray(sites) ? sites : [] }));
});

// Server-sent events: recent history first, then live entries (scraper log files + UI runs + LLM calls).
app.get('/api/logs/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`event: history\ndata: ${JSON.stringify(recentEntries())}\n\n`);
  const onEntry = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  logBus.on('entry', onEntry);
  req.on('close', () => { clearInterval(ping); logBus.off('entry', onEntry); });
});

app.use((err, _req, res, _next) => {
  res.status(err.status ?? 500).json({ error: err.message });
});

startFollowing();
const port = Number(process.env.UI_PORT ?? 8095);
const host = process.env.UI_HOST ?? '127.0.0.1'; // local only: this page can start paid runs and shows logs
app.listen(port, host, (err) => {
  if (err) {
    console.error(`cannot listen on ${host}:${port}: ${err.message}${err.code === 'EADDRINUSE' ? ' (set UI_PORT to another port)' : ''}`);
    process.exit(1);
  }
  console.log(`target_scraper UI on http://${host}:${port}`);
});
