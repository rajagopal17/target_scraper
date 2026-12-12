// Opportunity Explorer: facet filters over the exported CSV, LLM selection within the current filter, live logs.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (path, opts = {}) => {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
};
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 3200);
}

// ---------------------------------------------------------------- dimensions
const DAY = 86_400_000;
const today = new Date(new Date().toDateString()).getTime();
const daysLeft = (p) => (p.deadline ? Math.round((Date.parse(p.deadline + 'T00:00:00') - today) / DAY) : null);
const DEADLINE_ORDER = ['Overdue', 'Within 7 days', 'Within 30 days', 'Within 90 days', 'Later', 'No deadline'];
function deadlineBucket(p) {
  const d = daysLeft(p);
  if (d === null) return 'No deadline';
  if (d < 0) return 'Overdue';
  if (d <= 7) return 'Within 7 days';
  if (d <= 30) return 'Within 30 days';
  if (d <= 90) return 'Within 90 days';
  return 'Later';
}
const engagementBucket = (p) => (p.engagementMonths == null ? 'Not given' : p.engagementMonths <= 6 ? 'Up to 6 months' : p.engagementMonths <= 12 ? '7–12 months' : 'Over 12 months');

const DIMS = [
  { key: 'deadline', label: 'Deadline', tone: 'peach', values: (p) => [deadlineBucket(p)], order: DEADLINE_ORDER, open: true },
  { key: 'country', label: 'Country', tone: 'sky', values: (p) => p.countries, open: true, search: true },
  { key: 'sector', label: 'Sector / project type', tone: 'mint', values: (p) => p.sectors, open: true, search: true },
  { key: 'consultantType', label: 'Consultant type', tone: 'butter', values: (p) => [p.consultantType], open: true },
  { key: 'source', label: 'Source site', tone: 'sand', values: (p) => [p.source], open: false },
  { key: 'published', label: 'Published (month)', tone: 'rose', values: (p) => [p.published ? p.published.slice(0, 7) : 'Not given'], open: false, sortDesc: true },
  { key: 'engagement', label: 'Engagement length', tone: 'sage', values: (p) => [engagementBucket(p)], open: false },
  { key: 'expertise', label: 'Expertise', tone: 'sage', values: (p) => p.expertise, open: false, search: true },
];

const toneVars = (t) => `--tone:var(--${t});--tone-line:var(--${t}-line);--tone-ink:var(--${t}-ink)`;

// ---------------------------------------------------------------- state
const state = {
  file: null,
  projects: [],
  byId: new Map(),
  hay: new Map(),
  filters: Object.fromEntries(DIMS.map((d) => [d.key, new Set()])),
  keyword: '',
  mode: 'all',
  sort: 'deadline',
  limit: 60,
  selected: new Set(),
  ai: null, // { prompt, matches: Map<id,{score,reason}>, meta }
  facetQuery: {},
  facetExpanded: {},
  llm: { available: false },
};

const selKey = () => `sel:${state.file}`;
const saveSelection = () => localStorage.setItem(selKey(), JSON.stringify([...state.selected]));

// ---------------------------------------------------------------- filtering
function passes(p, exceptKey) {
  if (state.keyword && !state.hay.get(p.id).includes(state.keyword)) return false;
  for (const d of DIMS) {
    if (d.key === exceptKey) continue;
    const set = state.filters[d.key];
    if (set.size && !d.values(p).some((v) => set.has(v))) return false;
  }
  return true;
}
const filtered = () => state.projects.filter((p) => passes(p));

function visible(base) {
  let rows;
  if (state.mode === 'selected') rows = state.projects.filter((p) => state.selected.has(p.id));
  else if (state.mode === 'ai') rows = base.filter((p) => state.ai?.matches.has(p.id));
  else rows = base;
  const score = (p) => state.ai?.matches.get(p.id)?.score ?? 0;
  // soonest open deadline first; projects already closed go after those with no deadline
  const dl = (p) => { const d = daysLeft(p); return d === null ? 1e9 : d < 0 ? 2e9 - d : d; };
  const cmp = {
    deadline: (a, b) => dl(a) - dl(b),
    published: (a, b) => (b.published ?? '').localeCompare(a.published ?? ''),
    name: (a, b) => a.name.localeCompare(b.name),
    score: (a, b) => score(b) - score(a) || dl(a) - dl(b),
  }[state.sort];
  return rows.slice().sort(cmp);
}

// ---------------------------------------------------------------- render: facets
function renderFacets() {
  const host = $('#facetGroups');
  host.innerHTML = '';
  for (const d of DIMS) {
    const counts = new Map();
    for (const p of state.projects) {
      if (!passes(p, d.key)) continue;
      for (const v of d.values(p)) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    // keep checked values visible even when their count drops to 0
    for (const v of state.filters[d.key]) if (!counts.has(v)) counts.set(v, 0);
    let entries = [...counts.entries()];
    if (d.order) entries.sort((a, b) => d.order.indexOf(a[0]) - d.order.indexOf(b[0]));
    else if (d.sortDesc) entries.sort((a, b) => b[0].localeCompare(a[0]));
    else entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const all = new Set(state.projects.flatMap(d.values));
    if (all.size < 2) continue; // a dimension with one value can't filter anything

    const q = (state.facetQuery[d.key] ?? '').toLowerCase();
    if (q) entries = entries.filter(([v]) => v.toLowerCase().includes(q));
    const cap = state.facetExpanded[d.key] ? entries.length : 8;
    const on = state.filters[d.key].size;

    const det = document.createElement('details');
    det.className = 'facet';
    det.style.cssText = toneVars(d.tone);
    det.open = state.facetOpen?.[d.key] ?? d.open;
    det.addEventListener('toggle', () => ((state.facetOpen ??= {})[d.key] = det.open));
    det.innerHTML = `
      <summary><span>${esc(d.label)}${on ? `<span class="on-count">${on}</span>` : ''}</span></summary>
      ${d.search && all.size > 8 ? `<input class="facet-search" type="search" placeholder="Find ${esc(d.label.toLowerCase())}…" value="${esc(state.facetQuery[d.key] ?? '')}">` : ''}
      <ul class="opts">
        ${entries.slice(0, cap).map(([v, n]) => `
          <li><label class="opt ${n ? '' : 'zero'}">
            <input type="checkbox" value="${esc(v)}" ${state.filters[d.key].has(v) ? 'checked' : ''}>
            <span class="lbl" title="${esc(v)}">${esc(v)}</span><span class="n">${n}</span>
          </label></li>`).join('')}
      </ul>
      ${entries.length > 8 ? `<button class="link-btn more-opts" type="button">${state.facetExpanded[d.key] ? 'Show fewer' : `Show all ${entries.length}`}</button>` : ''}`;
    det.querySelectorAll('input[type=checkbox]').forEach((cb) => cb.addEventListener('change', () => {
      cb.checked ? state.filters[d.key].add(cb.value) : state.filters[d.key].delete(cb.value);
      state.limit = 60; update();
    }));
    const fs = det.querySelector('.facet-search');
    fs?.addEventListener('input', () => {
      state.facetQuery[d.key] = fs.value; renderFacets();
      const again = $$('.facet-search').find((el) => el.placeholder === fs.placeholder);
      again?.focus(); again?.setSelectionRange(fs.value.length, fs.value.length);
    });
    det.querySelector('.more-opts')?.addEventListener('click', () => { state.facetExpanded[d.key] = !state.facetExpanded[d.key]; renderFacets(); });
    host.append(det);
  }
}

// ---------------------------------------------------------------- render: chips, stats, list
function renderChips() {
  const host = $('#activeChips');
  const chips = [];
  if (state.keyword) chips.push({ tone: 'sand', label: `“${state.keyword}”`, clear: () => { state.keyword = ''; $('#keyword').value = ''; } });
  for (const d of DIMS) for (const v of state.filters[d.key]) chips.push({ tone: d.tone, label: `${d.label}: ${v}`, clear: () => state.filters[d.key].delete(v) });
  host.innerHTML = '';
  for (const c of chips) {
    const el = document.createElement('span');
    el.className = 'fchip'; el.style.cssText = toneVars(c.tone);
    el.innerHTML = `${esc(c.label)}<button type="button" aria-label="Remove filter">×</button>`;
    el.querySelector('button').onclick = () => { c.clear(); update(); };
    host.append(el);
  }
}

function renderStats(base) {
  const soon = base.filter((p) => { const d = daysLeft(p); return d !== null && d >= 0 && d <= 7; }).length;
  const countries = new Set(base.flatMap((p) => p.countries)).size;
  const sectors = new Set(base.flatMap((p) => p.sectors)).size;
  const items = [
    ['In filter', `${base.length}<span class="muted small"> / ${state.projects.length}</span>`, 'sky'],
    ['Closing ≤ 7 days', soon, 'peach'],
    ['Countries', countries, 'mint'],
    ['Sectors', sectors, 'butter'],
    ['AI matches', state.ai ? state.ai.matches.size : '—', 'rose'],
    ['Selected', state.selected.size, 'sage'],
  ];
  const srcs = new Set(state.projects.map((p) => p.source)).size;
  $('#heroSub').textContent = `${state.projects.length} projects from ${srcs} source${srcs === 1 ? '' : 's'} · dataset ${state.file?.replace(/^projects-|\.csv$/g, '') ?? '—'}`;
  $('#stats').innerHTML = items.map(([k, v]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('');
  $$('#stats .stat').forEach((el, i) => { el.style.cssText = toneVars(items[i][2]); }); // CSSOM: allowed by the CSP
}

function dueBadge(p) {
  const d = daysLeft(p);
  if (d === null) return '<span class="due none">No deadline</span>';
  const cls = d < 0 ? 'overdue' : d <= 7 ? 'soon' : d <= 30 ? 'month' : 'later';
  const txt = d < 0 ? `Closed ${-d}d ago` : d === 0 ? 'Closes today' : `${d} day${d === 1 ? '' : 's'} left`;
  return `<span class="due ${cls}">${txt}</span>`;
}

function card(p) {
  const m = state.ai?.matches.get(p.id);
  const exp = p.expertise.slice(0, 4).map((e) => `<span class="chip exp" title="${esc(e)}">${esc(e)}</span>`).join('');
  return `
    <li class="card ${m ? 'ai-hit' : ''}">
      <input type="checkbox" class="pick" data-id="${p.id}" ${state.selected.has(p.id) ? 'checked' : ''} aria-label="Select project">
      <h3><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.name)}</a></h3>
      <div class="side">${dueBadge(p)}<span class="date-sm">${p.deadline ? `due ${esc(p.deadline)}` : ''}${p.published ? ` · pub ${esc(p.published)}` : ''}</span></div>
      <div class="meta">
        ${p.countries.map((c) => `<span class="chip country">${esc(c)}</span>`).join('')}
        ${p.sectors.map((s) => `<span class="chip sector" title="${esc(s)}">${esc(s)}</span>`).join('')}
        <span class="chip ctype">${esc(p.consultantType)}</span>
        ${p.engagementMonths ? `<span class="chip ctype">${p.engagementMonths} mo</span>` : ''}
        <span class="chip source">${esc(p.source)}</span>
        ${exp}
      </div>
      ${m ? `<div class="reason"><span class="score" title="AI fit ${m.score}/3">${'●'.repeat(m.score)}${'○'.repeat(3 - m.score)}</span><span>${esc(m.reason)}</span></div>` : ''}
    </li>`;
}

function renderList(base) {
  const rows = visible(base);
  const list = $('#projectList');
  if (!rows.length) {
    const why = state.mode === 'ai' ? (state.ai ? 'No AI matches inside the current filter.' : 'Ask the AI above to see matches here.')
      : state.mode === 'selected' ? 'Nothing selected yet. Tick projects to collect them here.' : 'No projects match these filters.';
    list.innerHTML = `<li class="empty">${why}</li>`;
  } else list.innerHTML = rows.slice(0, state.limit).map(card).join('');
  $('#showMore').hidden = rows.length <= state.limit;
  $('#showMore').textContent = `Show more (${rows.length - state.limit} left)`;
  $('#cntAll').textContent = base.length;
  $('#cntAi').textContent = state.ai ? base.filter((p) => state.ai.matches.has(p.id)).length : 0;
  $('#cntSel').textContent = state.selected.size;
}

let estimateTimer;
function update() {
  const base = filtered();
  renderFacets(); renderChips(); renderStats(base); renderList(base);
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(() => refreshEstimate(base), 350);
}

// ---------------------------------------------------------------- AI selection
async function refreshEstimate(base) {
  const el = $('#aiEstimate');
  if (!state.llm.available) { el.textContent = 'AI is off: set OPENAI_API_KEY in .env and restart the UI.'; return; }
  if (!base.length) { el.textContent = 'No projects in the current filter.'; return; }
  if (base.length > state.llm.maxRows) { el.textContent = `${base.length} projects in filter; narrow to ${state.llm.maxRows} or fewer to ask AI.`; return; }
  try {
    const e = await api('/api/select/estimate', { method: 'POST', body: { file: state.file, ids: base.map((p) => p.id) } });
    el.textContent = `Searches the ${e.rows} projects in your filter · ${e.batches} call${e.batches > 1 ? 's' : ''} · ~${Math.round((e.inputTokens + e.outputTokens) / 1000)}k tokens${e.usd != null ? ` · ≈ $${e.usd.toFixed(3)}` : ''}${budgetText(e.budget)}`;
  } catch { /* estimate is best effort */ }
}

const budgetText = (b) => (b ? ` · today $${b.spentTodayUsd.toFixed(2)} of $${b.dailyUsd.toFixed(2)} AI budget` : '');

async function runAi() {
  const prompt = $('#aiPrompt').value.trim();
  if (!prompt) { $('#aiPrompt').focus(); toast('Describe what you are looking for first.'); return; }
  const base = filtered();
  const status = $('#aiStatus');
  const btn = $('#aiRun');
  btn.disabled = true; status.hidden = false; status.className = 'ai-status';
  status.innerHTML = `<span class="loader"></span>Reading ${base.length} projects…`;
  try {
    const r = await api('/api/select', { method: 'POST', body: { file: state.file, ids: base.map((p) => p.id), prompt } });
    state.ai = { prompt, matches: new Map(r.matches.map((m) => [m.id, m])), meta: r };
    state.mode = 'ai'; state.sort = 'score'; state.limit = 60;
    $('#sortSelect').value = 'score'; setModeButtons();
    status.innerHTML = `<b>${r.matches.length}</b> of ${base.length} projects match · ${r.usage.input + r.usage.output} tokens${r.usd != null ? ` · $${r.usd.toFixed(4)}` : ''} · ${esc(r.model)}${esc(budgetText(r.budget))}
      ${r.matches.length ? ' · <button class="link-btn" id="aiSelectAll" type="button">Select all matches</button> · <button class="link-btn" id="aiSelectStrong" type="button">Select strong fits only</button>' : ''}`;
    $('#aiSelectAll')?.addEventListener('click', () => { r.matches.forEach((m) => state.selected.add(m.id)); saveSelection(); update(); toast(`${r.matches.length} projects selected`); });
    $('#aiSelectStrong')?.addEventListener('click', () => { const s = r.matches.filter((m) => m.score === 3); s.forEach((m) => state.selected.add(m.id)); saveSelection(); update(); toast(`${s.length} strong fits selected`); });
    $('#aiClear').hidden = false;
    update();
  } catch (e) {
    status.className = 'ai-status err'; status.textContent = e.message;
  } finally { btn.disabled = false; }
}

// ---------------------------------------------------------------- export
function exportSelected() {
  const rows = state.projects.filter((p) => state.selected.has(p.id));
  if (!rows.length) { toast('Select some projects first.'); return; }
  const cols = ['id', 'project_name', 'location', 'sector', 'expertise', 'consultant_type', 'engagement_period_months', 'published_date', 'deadline', 'related_url', 'ai_fit', 'ai_reason'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = rows.map((p) => {
    const m = state.ai?.matches.get(p.id);
    return [p.id, p.name, p.location, p.sectors.join('; '), p.expertise.join(', '), p.consultantType, p.engagementMonths ?? '', p.published ?? '', p.deadline ?? '', p.url, m?.score ?? '', m?.reason ?? ''].map(q).join(',');
  });
  const blob = new Blob(['﻿' + [cols.join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `selected-${state.file.replace(/\.csv$/, '')}.csv` });
  a.click(); URL.revokeObjectURL(a.href);
  toast(`Exported ${rows.length} projects`);
}

// ---------------------------------------------------------------- data loading
async function loadDatasets(keep) {
  const list = await api('/api/datasets');
  const sel = $('#datasetSelect');
  sel.innerHTML = list.map((d, i) => `<option value="${esc(d.name)}">${esc(d.name.replace(/^projects-|\.csv$/g, ''))}${i === 0 ? ' (latest)' : ''}</option>`).join('');
  if (!list.length) sel.innerHTML = '<option>no CSV in data/</option>';
  sel.value = keep && list.some((d) => d.name === keep) ? keep : list[0]?.name ?? '';
  return list;
}

async function loadProjects(file) {
  const { file: f, projects } = await api(`/api/projects${file ? `?file=${encodeURIComponent(file)}` : ''}`);
  state.file = f; state.projects = projects;
  state.byId = new Map(projects.map((p) => [p.id, p]));
  state.hay = new Map(projects.map((p) => [p.id, [p.name, p.location, p.sectors.join(' '), p.expertise.join(' '), p.consultantType, p.source].join(' ').toLowerCase()]));
  state.selected = new Set(JSON.parse(localStorage.getItem(selKey()) ?? '[]').filter((id) => state.byId.has(id)));
  state.ai = null; $('#aiStatus').hidden = true; $('#aiClear').hidden = true;
  if (state.mode === 'ai') { state.mode = 'all'; setModeButtons(); }
  update();
}

function setModeButtons() {
  $$('.seg').forEach((b) => { const on = b.dataset.mode === state.mode; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
}

// ---------------------------------------------------------------- logs
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const logState = { entries: [], levels: new Set(['info', 'warn', 'error', 'fatal']), source: '', site: '', q: '', sites: new Set(), unseen: 0 };
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function logPasses(e) {
  if (!logState.levels.has(e.level)) return false;
  if (logState.source && e.source !== logState.source) return false;
  if (logState.site && e.site !== logState.site) return false;
  if (logState.q && !(`${e.msg} ${JSON.stringify(e.details ?? '')} ${e.site ?? ''}`.toLowerCase().includes(logState.q))) return false;
  return true;
}
function flat(obj, prefix = '') {
  return Object.entries(obj ?? {}).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? flat(v, `${prefix}${k}.`) : [[`${prefix}${k}`, Array.isArray(v) ? v.join(', ') : v]]));
}
function logRow(e) {
  const li = document.createElement('li');
  li.className = `log lv-${e.level} src-${e.source}`;
  const kv = flat(e.details).slice(0, 14).map(([k, v]) => `<span>${esc(k)}=<b>${esc(String(v).slice(0, 120))}</b></span>`).join('');
  li.innerHTML = `<span class="t">${fmtTime(e.time)}</span><span class="l">${esc(e.level)}</span><span class="s" title="${esc(e.site ?? '')}">${esc(e.site ?? '—')}</span>
    <div><div class="m">${esc(e.msg)}</div>${kv ? `<div class="kv">${kv}</div>` : ''}</div>`;
  return li;
}
function renderLogs() {
  const list = $('#logList');
  const frag = document.createDocumentFragment();
  const rows = logState.entries.filter(logPasses);
  rows.slice(-1500).forEach((e) => frag.append(logRow(e)));
  list.replaceChildren(frag);
  if (!rows.length) list.innerHTML = '<li class="empty">No log lines match.</li>';
  if ($('#logFollow').checked) list.scrollTop = list.scrollHeight;
}
function addSite(s) {
  if (!s || logState.sites.has(s)) return;
  logState.sites.add(s);
  $('#logSite').insertAdjacentHTML('beforeend', `<option value="${esc(s)}">${esc(s)}</option>`);
}
function onLog(e) {
  logState.entries.push(e);
  if (logState.entries.length > 4000) logState.entries.splice(0, 1000);
  addSite(e.site);
  if ($('#view-logs').hidden) {
    if (e.level === 'warn' || e.level === 'error' || e.level === 'fatal') { logState.unseen++; $('#logBadge').hidden = false; $('#logBadge').textContent = logState.unseen; }
    return;
  }
  if (!logPasses(e)) return;
  const list = $('#logList');
  list.querySelector('.empty')?.remove();
  list.append(logRow(e));
  if ($('#logFollow').checked) list.scrollTop = list.scrollHeight;
}
function connectLogs() {
  const es = new EventSource('/api/logs/stream');
  es.addEventListener('history', (ev) => { logState.entries = JSON.parse(ev.data); logState.entries.forEach((e) => addSite(e.site)); renderLogs(); });
  es.onmessage = (ev) => onLog(JSON.parse(ev.data));
}

// ---------------------------------------------------------------- runs
let runPoll;
async function refreshRun() {
  const s = await api('/api/runs');
  const pill = $('#runPill');
  const failed = !s.running && s.last && s.last.exitCode !== 0;
  pill.className = `pill ${s.running ? 'pill-running' : failed ? 'pill-failed' : 'pill-idle'}`;
  pill.textContent = s.running ? 'scrape running…' : failed ? 'last run failed' : s.last ? 'last run ok' : 'idle';
  $('#runStart').disabled = s.running;
  $('#runInfo').textContent = s.running ? `Started ${fmtTime(s.current.startedAt)} ${s.current.args.join(' ')}` : s.last ? `Last: ${fmtTime(s.last.finishedAt)} · exit ${s.last.exitCode} ${s.last.args.join(' ')}` : '';
  if (s.running && !runPoll) runPoll = setInterval(refreshRun, 2000);
  if (!s.running && runPoll) {
    clearInterval(runPoll); runPoll = null;
    const wasLatest = $('#datasetSelect').selectedIndex === 0;
    const list = await loadDatasets(state.file);
    if (wasLatest && list[0] && list[0].name !== state.file) { $('#datasetSelect').value = list[0].name; await loadProjects(list[0].name); toast('New export loaded'); }
    else if (wasLatest) { await loadProjects(state.file); }
  }
}
async function startRun() {
  const dryRun = $('#runDry').checked;
  if (!dryRun && !confirm('Live run: this saves results and can spend LLM tokens. Continue?')) return;
  const sites = $('#runSites').value.split(',').map((s) => s.trim()).filter(Boolean);
  try {
    await api('/api/runs', { method: 'POST', body: { dryRun, force: $('#runForce').checked, sites } });
    toast('Run started; follow it below');
    refreshRun();
  } catch (e) { toast(e.message); }
}

// ---------------------------------------------------------------- wiring
function showView(v) {
  const go = () => {
    $$('.view-tab').forEach((t) => t.setAttribute('aria-selected', t.dataset.view === v));
    $('#view-projects').hidden = v !== 'projects';
    $('#view-logs').hidden = v !== 'logs';
    if (v === 'logs') { logState.unseen = 0; $('#logBadge').hidden = true; renderLogs(); }
  };
  document.startViewTransition ? document.startViewTransition(go) : go();
}

function wire() {
  $$('.view-tab').forEach((t) => t.addEventListener('click', () => showView(t.dataset.view)));
  $('#datasetSelect').addEventListener('change', (e) => loadProjects(e.target.value));
  let kt; $('#keyword').addEventListener('input', (e) => { clearTimeout(kt); kt = setTimeout(() => { state.keyword = e.target.value.trim().toLowerCase(); state.limit = 60; update(); }, 180); });
  $('#clearFilters').addEventListener('click', () => { DIMS.forEach((d) => state.filters[d.key].clear()); state.keyword = ''; $('#keyword').value = ''; update(); });
  $$('.seg').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; state.limit = 60; setModeButtons(); update(); }));
  $('#sortSelect').addEventListener('change', (e) => { state.sort = e.target.value; update(); });
  $('#showMore').addEventListener('click', () => { state.limit += 60; renderList(filtered()); });
  $('#projectList').addEventListener('change', (e) => {
    if (!e.target.matches('.pick')) return;
    const id = Number(e.target.dataset.id);
    e.target.checked ? state.selected.add(id) : state.selected.delete(id);
    saveSelection(); renderStats(filtered()); $('#cntSel').textContent = state.selected.size;
  });
  $('#selectVisible').addEventListener('click', () => { visible(filtered()).slice(0, state.limit).forEach((p) => state.selected.add(p.id)); saveSelection(); update(); });
  $('#clearSelection').addEventListener('click', () => { state.selected.clear(); saveSelection(); update(); });
  $('#exportSel').addEventListener('click', exportSelected);
  $('#aiRun').addEventListener('click', runAi);
  $('#aiPrompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runAi(); });
  $('#aiClear').addEventListener('click', () => { state.ai = null; $('#aiStatus').hidden = true; $('#aiClear').hidden = true; if (state.mode === 'ai') { state.mode = 'all'; setModeButtons(); } update(); });

  $('#levelToggles').innerHTML = LOG_LEVELS.map((l) => `<button type="button" class="lvl-btn lv-${l}" data-level="${l}" aria-pressed="${logState.levels.has(l)}">${l}</button>`).join('');
  $$('.lvl-btn').forEach((b) => b.addEventListener('click', () => {
    const l = b.dataset.level; const on = !logState.levels.has(l);
    const group = l === 'error' ? ['error', 'fatal'] : l === 'debug' ? ['debug', 'trace'] : [l];
    group.forEach((x) => (on ? logState.levels.add(x) : logState.levels.delete(x)));
    b.setAttribute('aria-pressed', on); renderLogs();
  }));
  $('#logSource').addEventListener('change', (e) => { logState.source = e.target.value; renderLogs(); });
  $('#logSite').addEventListener('change', (e) => { logState.site = e.target.value; renderLogs(); });
  let lt; $('#logSearch').addEventListener('input', (e) => { clearTimeout(lt); lt = setTimeout(() => { logState.q = e.target.value.trim().toLowerCase(); renderLogs(); }, 200); });
  $('#logFollow').addEventListener('change', (e) => { if (e.target.checked) $('#logList').scrollTop = $('#logList').scrollHeight; });
  $('#runStart').addEventListener('click', startRun);
}

(async function init() {
  wire();
  const cfg = await api('/api/config');
  state.llm = cfg.llm;
  $('#aiModel').textContent = cfg.llm.available ? `model: ${cfg.llm.model}` : 'AI unavailable';
  $('#aiRun').disabled = !cfg.llm.available;
  const list = await loadDatasets();
  await loadProjects(list[0]?.name);
  connectLogs();
  refreshRun();
})().catch((e) => { toast(`Failed to load: ${e.message}`); $('#heroSub').textContent = `Failed to load: ${e.message}`; });
