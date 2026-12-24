import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer, type ServerOptions } from '../../src/api/server.js';
import { assertPublicUrl, isBlockedAddress, parseApiKeys, weakKeyProblems } from '../../src/api/guard.js';
import { TargetScraperClient, ScraperApiError } from '../../clients/target-scraper-client/index.js';
import { makeTestApp, testConfig } from '../helpers/app.js';

const READ = 'r'.repeat(40), RUN = 'u'.repeat(40);
const KEYS = `reporting:read:${READ};pipeline:run:${RUN}`;
const ADMIN = { 'x-api-key': 'test-key' };
let closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });

async function server(o: { limits?: Partial<{ requestsPerMinute: number; runsPerHour: number; authFailuresPerMinute: number }>; opts?: ServerOptions } = {}) {
  const config = testConfig((c) => { Object.assign(c.api.rateLimit, o.limits ?? {}); });
  const app = await makeTestApp({ config, extraApiKeys: KEYS });
  const f = await buildServer(app, { resolveHost: async () => ['93.184.216.34'], ...o.opts });
  closers.push(async () => { await app.orchestrator.waitForRun(); await f.close(); });
  return { f, app };
}

describe('API guardrails', () => {
  it('scopes: read key reads, cannot run or administer; run key starts runs, cannot administer', async () => {
    const { f } = await server();
    const as = (key: string) => ({ 'x-api-key': key });
    expect((await f.inject({ method: 'GET', url: '/api/v1/projects', headers: as(READ) })).statusCode).toBe(200);
    const denied = await f.inject({ method: 'POST', url: '/api/v1/runs', headers: as(READ), payload: { dryRun: true } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('FORBIDDEN');
    expect((await f.inject({ method: 'POST', url: '/api/v1/runs', headers: as(RUN), payload: { dryRun: true, siteIds: ['adb_cms'] } })).statusCode).toBe(202);
    const site = { id: 'newsite', name: 'New', entryUrl: 'https://example.org/jobs' };
    expect((await f.inject({ method: 'POST', url: '/api/v1/sites', headers: as(RUN), payload: site })).statusCode).toBe(403);
    expect((await f.inject({ method: 'POST', url: '/api/v1/skills/adb_cms/1/approve', headers: as(RUN), payload: { approvedBy: 'x' } })).statusCode).toBe(403);
    expect((await f.inject({ method: 'POST', url: '/api/v1/sites', headers: ADMIN, payload: site })).statusCode).toBe(201);
  });

  it('audit actor is the key name, not the name claimed in the body', async () => {
    const { f, app } = await server();
    await f.inject({ method: 'POST', url: '/api/v1/runs', headers: { 'x-api-key': RUN }, payload: { dryRun: true, siteIds: ['adb_cms'] } });
    const row = (await app.repo.query("SELECT actor, details FROM audit_log WHERE event = 'api_call' ORDER BY id DESC LIMIT 1"))[0] as { actor: string; details: string };
    expect(row.actor).toBe('pipeline');
    expect(JSON.parse(row.details).requestId).toBeTruthy();
  });

  it('rate limits per key with Retry-After, and a tighter limit on starting runs', async () => {
    const { f } = await server({ limits: { requestsPerMinute: 3, runsPerHour: 1 } });
    const h = { 'x-api-key': READ };
    for (let i = 0; i < 3; i++) expect((await f.inject({ method: 'GET', url: '/api/v1/runs', headers: h })).statusCode).toBe(200);
    const limited = await f.inject({ method: 'GET', url: '/api/v1/runs', headers: h });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // another key has its own window
    expect((await f.inject({ method: 'GET', url: '/api/v1/runs', headers: ADMIN })).statusCode).toBe(200);
    const run = { 'x-api-key': RUN };
    expect((await f.inject({ method: 'POST', url: '/api/v1/runs', headers: run, payload: { dryRun: true, siteIds: ['adb_cms'] } })).statusCode).toBe(202);
    expect((await f.inject({ method: 'POST', url: '/api/v1/runs', headers: run, payload: { dryRun: true } })).statusCode).toBe(429);
  });

  it('stop and restart: run scope, plain refusals, and a stop is never held back by the runs-per-hour limit', async () => {
    const { f, app } = await server({ limits: { runsPerHour: 1 } });
    const post = (url: string, key: string) => f.inject({ method: 'POST', url: `/api/v1${url}`, headers: { 'x-api-key': key } });
    expect((await post('/runs/x/stop', READ)).statusCode).toBe(403);
    expect((await post('/runs/x/restart', READ)).statusCode).toBe(403);
    const started = await f.inject({ method: 'POST', url: '/api/v1/runs', headers: { 'x-api-key': RUN }, payload: { dryRun: true, siteIds: ['adb_cms'] } });
    const id = started.json().runId as string;
    await app.orchestrator.waitForRun(id);
    expect((await post(`/runs/${id}/restart`, RUN)).statusCode).toBe(429); // a restart starts a run
    const done = await post(`/runs/${id}/stop`, RUN);
    expect(done.statusCode).toBe(409);
    expect(done.json().error.code).toBe('CONFLICT');
    expect((await post('/runs/no-such-run/stop', RUN)).json().error.code).toBe('NOT_FOUND');
  });

  it('throttles repeated bad keys from one address', async () => {
    const { f } = await server({ limits: { authFailuresPerMinute: 2 } });
    const bad = { 'x-api-key': 'guess' };
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites', headers: bad })).statusCode).toBe(401);
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites', headers: bad })).statusCode).toBe(401);
    expect((await f.inject({ method: 'GET', url: '/api/v1/sites', headers: bad })).statusCode).toBe(429);
  });

  it('SSRF: site URLs that reach internal addresses are refused', async () => {
    const { f } = await server({ opts: { resolveHost: async (h) => (h === 'intranet.example.com' ? ['10.1.2.3'] : ['93.184.216.34']) } });
    const post = (entryUrl: string, id = 'probe') => f.inject({ method: 'POST', url: '/api/v1/sites', headers: ADMIN, payload: { id, name: 'x', entryUrl } });
    for (const u of ['http://169.254.169.254/latest/meta-data', 'http://localhost:8085/api/v1/sites', 'http://127.0.0.1/', 'http://[::1]/',
      'https://intranet.example.com/', 'http://router/', 'file:///etc/passwd', 'https://user:pw@example.org/']) {
      const r = await post(u);
      expect(r.statusCode, u).toBe(400);
    }
    expect((await post('https://example.org/tenders')).statusCode).toBe(201);
    const put = await f.inject({ method: 'PUT', url: '/api/v1/sites/probe', headers: ADMIN, payload: { entryUrl: 'http://192.168.1.1/' } });
    expect(put.statusCode).toBe(400);
  });

  it('input limits: bad ids, unknown run fields, oversized bodies, request id echo', async () => {
    const { f } = await server();
    expect((await f.inject({ method: 'POST', url: '/api/v1/runs', headers: ADMIN, payload: { siteIds: ['../etc'] } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/api/v1/runs', headers: ADMIN, payload: { dryRun: true, extra: 1 } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'GET', url: '/api/v1/runs?limit=abc', headers: ADMIN })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/api/v1/review/abc/resolve', headers: ADMIN, payload: { by: 'x', action: 'dismiss' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'GET', url: '/api/v1/projects?deadline_from=tomorrow', headers: ADMIN })).statusCode).toBe(400);
    const big = await f.inject({ method: 'POST', url: '/api/v1/runs', headers: { ...ADMIN, 'content-type': 'application/json' }, payload: JSON.stringify({ x: 'a'.repeat(300_000) }) });
    expect(big.statusCode).toBe(413);
    const r = await f.inject({ method: 'GET', url: '/api/v1/health', headers: { 'x-request-id': 'caller-1234' } });
    expect(r.headers['x-request-id']).toBe('caller-1234');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('client: retries reads on 429 using Retry-After, surfaces errors with request id, refuses plain HTTP to remote hosts', async () => {
    const { f } = await server({ limits: { requestsPerMinute: 1 } });
    await f.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    const calls: number[] = [];
    const fetchImpl: typeof fetch = async (u, i) => { calls.push(Date.now()); return fetch(u, i); };
    const client = new TargetScraperClient({ baseUrl: base, apiKey: READ, fetchImpl, retries: 1, maxRetryAfterMs: 0 });
    await client.listRuns();
    const e = await client.listRuns().catch((x) => x);
    expect(e).toBeInstanceOf(ScraperApiError);
    expect(e.status).toBe(429);
    expect(e.retryAfterMs).toBeGreaterThan(0);
    expect(e.requestId).toBeTruthy();
    expect(calls.length).toBe(2); // Retry-After longer than maxRetryAfterMs: no pointless retry
    expect(() => new TargetScraperClient({ baseUrl: 'http://scraper.example.com', apiKey: 'k' })).toThrow(/plain HTTP/);
    expect(() => new TargetScraperClient({ baseUrl: 'http://scraper:8085', apiKey: 'k' })).not.toThrow(); // docker service name
    expect(() => new TargetScraperClient({ baseUrl: 'https://scraper.example.com', apiKey: 'k' })).not.toThrow();
  });
});

describe('guard helpers', () => {
  it('parses scoped keys and rejects malformed entries', async () => {
    expect(parseApiKeys('a'.repeat(40), KEYS).map((p) => `${p.name}:${p.scope}`)).toEqual(['admin:admin', 'reporting:read', 'pipeline:run']);
    expect(() => parseApiKeys('', 'nocolons')).toThrow(/name:scope:key/);
    expect(() => parseApiKeys('', `x:superuser:${READ}`)).toThrow(/scope/);
    expect(() => parseApiKeys('', `x:read:${READ};x:run:${RUN}`)).toThrow(/duplicate/);
  });
  it('flags short and placeholder keys', async () => {
    expect(weakKeyProblems('dev-local-key')).toHaveLength(1);
    expect(weakKeyProblems('change-me-to-a-long-random-string-please')[0]).toMatch(/placeholder/);
    expect(weakKeyProblems('Zq3'.repeat(15), `ci:read:short`)).toEqual(['key "ci" is shorter than 32 characters']);
  });
  it('classifies addresses', async () => {
    for (const ip of ['10.0.0.1', '172.20.1.1', '192.168.0.5', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '172.32.0.1']) expect(isBlockedAddress(ip), ip).toBe(false);
  });
  it('rejects hosts that do not resolve', async () => {
    await expect(assertPublicUrl('https://nope.invalid/', async () => { throw new Error('ENOTFOUND'); })).rejects.toThrow(/does not resolve/);
  });
});
