// Run: npm --prefix ui test   (Node's built-in runner; no extra dependencies)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { allowedHosts, hostGuard, originGuard, tokenGuard, securityHeaders, assertSafeBinding } from '../lib/security.mjs';
import { createBudget } from '../lib/budget.mjs';

const TOKEN = 'a'.repeat(32);
let server, base, port;

function buildApp(p, token) {
  const hosts = allowedHosts(p, 'my-box');
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders(), hostGuard(hosts), tokenGuard(token), originGuard(hosts), express.json());
  app.get('/', (_q, r) => r.send('page'));
  app.get('/api/x', (_q, r) => r.json({ ok: true }));
  app.post('/api/x', (q, r) => r.json({ got: q.body }));
  return app;
}
async function start(token) {
  const s = await new Promise((ok) => { const x = buildApp(0, token).listen(0, '127.0.0.1', () => ok(x)); });
  const p = s.address().port;
  s.close();
  // rebuild with the real port so the Host allow-list matches
  return new Promise((ok) => { const x = buildApp(p, token).listen(p, '127.0.0.1', () => ok({ s: x, p })); });
}
const req = (path, { headers = {}, ...o } = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...o, headers });
// fetch() forbids setting Host, so the rebinding case uses node:http directly.
import http from 'node:http';
const rawGet = (path, hostHeader) => new Promise((ok, no) => {
  http.get({ host: '127.0.0.1', port, path, headers: { Host: hostHeader } }, (r) => { r.resume(); ok(r.statusCode); }).on('error', no);
});

before(async () => { ({ s: server, p: port } = await start('')); base = `http://127.0.0.1:${port}`; });
after(() => server.close());

test('DNS rebinding: a foreign Host header is refused, loopback and allow-listed names pass', async () => {
  assert.equal(await rawGet('/api/x', `attacker.example:${port}`), 403);
  assert.equal(await rawGet('/api/x', `127.0.0.1:${port}`), 200);
  assert.equal(await rawGet('/api/x', `localhost:${port}`), 200);
  assert.equal(await rawGet('/api/x', `my-box:${port}`), 200);
  assert.equal(await rawGet('/api/x', `localhost:${port + 1}`), 403);
});

test('CSRF: simple cross-site POSTs are refused', async () => {
  const textPlain = await req('/api/x', { method: 'POST', body: '{"dryRun":false}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(textPlain.status, 415);
  const form = await req('/api/x', { method: 'POST', body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  const foreign = await req('/api/x', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  const crossSite = await req('/api/x', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const nullOrigin = await req('/api/x', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Origin: 'null' } });
  assert.equal(nullOrigin.status, 403);
});

test('same-origin JSON POST from our own page passes', async () => {
  const r = await req('/api/x', { method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { got: { a: 1 } });
});

test('security headers are set and X-Powered-By is gone', async () => {
  const r = await req('/');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal((await req('/api/x')).headers.get('cache-control'), 'no-store');
});

test('token mode: API needs the cookie or bearer; ?token= signs in', async () => {
  const { s, p } = await start(TOKEN);
  const b = `http://127.0.0.1:${p}`;
  try {
    assert.equal((await fetch(`${b}/api/x`)).status, 401);
    assert.equal((await fetch(`${b}/`)).status, 200, 'the static page itself is not gated');
    assert.equal((await fetch(`${b}/?token=wrong`, { redirect: 'manual' })).status, 401);
    const signIn = await fetch(`${b}/?token=${TOKEN}`, { redirect: 'manual' });
    assert.equal(signIn.status, 303);
    const cookie = signIn.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.equal((await fetch(`${b}/api/x`, { headers: { Cookie: cookie.split(';')[0] } })).status, 200);
    assert.equal((await fetch(`${b}/api/x`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal((await fetch(`${b}/api/x`, { headers: { Authorization: 'Bearer nope' } })).status, 401);
  } finally { s.close(); }
});

test('binding beyond loopback without a token is refused', () => {
  assert.throws(() => assertSafeBinding('0.0.0.0', ''), /UI_TOKEN/);
  assert.doesNotThrow(() => assertSafeBinding('0.0.0.0', TOKEN));
  assert.doesNotThrow(() => assertSafeBinding('127.0.0.1', ''));
});

test('budget: daily cap, single flight, persisted across instances, resets next day', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-budget-'));
  try {
    let day = '2026-12-12';
    const file = join(dir, 'spend.json');
    const b = createBudget({ file, dailyUsd: 1, now: () => day });
    const t = b.reserve(0.4);
    assert.throws(() => b.reserve(0.1), (e) => e.status === 409, 'second concurrent selection is refused');
    t.commit(0.6); t.release();
    assert.equal(b.status().spentTodayUsd, 0.6);
    assert.throws(() => b.reserve(0.5), (e) => e.status === 429, 'would pass the cap');
    const again = createBudget({ file, dailyUsd: 1, now: () => day });
    assert.equal(again.status().spentTodayUsd, 0.6, 'survives a restart');
    day = '2026-12-13';
    assert.equal(again.status().spentTodayUsd, 0);
    again.reserve(0.9).release();
    assert.throws(() => createBudget({ file, dailyUsd: 0 }), /positive/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
