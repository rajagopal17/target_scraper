import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlaywrightFetcher } from '../../src/browser/fetcher.js';
import { BudgetGuard, RunBudget } from '../../src/core/budget.js';
import { RobotsDisallowedError, SiteBlockedError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/log/logger.js';
import { executeSkill } from '../../src/skills/executor.js';
import { parseSkillYaml } from '../../src/skills/schema.js';
import { ADB_SITE, fixture, makeTestApp, TODAY, testConfig } from '../helpers/app.js';

const hasBrowser = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

describe.skipIf(!hasBrowser)('Playwright fetcher against a local server (F7, real Chromium)', () => {
  let base = '';
  let srv: http.Server;
  const hits: Record<string, number> = {};
  const fetcher = new PlaywrightFetcher({ userAgent: 'target_scraper/1.0 (+test)', requestDelayMs: [0, 0], retryDelaysMs: [10, 10], blockedRetryDelayMs: 10 }, silentLogger());

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const url = req.url ?? '/';
      hits[url] = (hits[url] ?? 0) + 1;
      const html = (s: string, status = 200) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end(s); };
      if (url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nDisallow: /private\n'); return; }
      if (url === '/img.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.alloc(10)); return; }
      if (url.startsWith('/consulting?page=1')) return html(fixture('adb_cms/listing_p1.html').replace('</main>', '<img src="/img.png"></main>'));
      if (url.startsWith('/consulting?page=2')) return html(fixture('adb_cms/listing_p2.html'));
      const m = /^\/notice\/(\d+)/.exec(url);
      if (m) return html(fixture(`adb_cms/notice_${m[1]}.html`));
      if (url === '/challenge') return html('<html><head><title>Just a moment...</title></head><body><form id="challenge-form"></form></body></html>');
      if (url === '/forbidden') return html('no', 403);
      if (url === '/rate-limited') {
        if (hits[url] === 1) { res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '0' }); res.end('slow down'); return; }
        return html('<main>notice ok</main>');
      }
      if (url === '/rate-limited-long') { res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '3600' }); res.end('slow down'); return; }
      if (url === '/private/x') return html('secret');
      if (url === '/redir-out') { res.writeHead(302, { location: base.replace('127.0.0.1', 'localhost') + '/private/x' }); res.end(); return; }
      html('not found', 404);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await fetcher.close();
    srv.close();
  });

  it('navigates, blocks images, and executes the ADB skill end-to-end', async () => {
    const cfg = testConfig();
    const guard = new BudgetGuard(cfg.budgets.perSiteDefault, new RunBudget(1e9, 3600));
    const session = await fetcher.open('adb_cms', { budget: guard, respectRobots: true });
    try {
      const yaml = fixture('adb_cms/skill.yaml').replace('https://cms.adb.org/consulting?page=1', `${base}/consulting?page=1`);
      const skill = parseSkillYaml(yaml);
      const app = await makeTestApp();
      const site = { ...ADB_SITE, entryUrl: base, status: 'ready' as const, createdAt: '', updatedAt: '', auth: 'none' as const, attachments: false, enabled: true };
      const r = await executeSkill(skill, session, { site, repo: app.repo, runId: 'r', today: TODAY, logger: silentLogger(), budget: guard });
      expect(r.driftSignals).toEqual([]);
      expect(r.pagesVisited).toBe(2);
      expect(r.candidates).toHaveLength(7);
      expect(r.candidates[0].url).toBe(`${base}/notice/12345`);
      expect(r.candidates[0].detail?.markdown).toMatch(/Expertise: gender analysis/);
      expect(hits['/img.png'] ?? 0).toBe(0);
      expect(guard.remaining().used.listingPage).toBeGreaterThanOrEqual(2);
    } finally {
      guard.dispose();
      await session.close();
    }
  });

  it('respects robots.txt for public sites', async () => {
    const session = await fetcher.open('t', { respectRobots: true });
    try {
      await expect(session.goto(`${base}/private/x`, 'detail')).rejects.toBeInstanceOf(RobotsDisallowedError);
      expect(hits['/private/x'] ?? 0).toBe(0);
    } finally { await session.close(); }
  });

  it('checks robots.txt on redirect targets before requesting them', async () => {
    const session = await fetcher.open('t', { respectRobots: true });
    try {
      const before = hits['/private/x'] ?? 0;
      await expect(session.goto(`${base}/redir-out`, 'listing')).rejects.toBeInstanceOf(RobotsDisallowedError);
      expect(hits['/redir-out']).toBe(1);
      expect(hits['/private/x'] ?? 0).toBe(before);
    } finally { await session.close(); }
  });

  it('detects a bot challenge and stops (no bypass)', async () => {
    const session = await fetcher.open('t', {});
    try {
      await expect(session.goto(`${base}/challenge`, 'listing')).rejects.toBeInstanceOf(SiteBlockedError);
      expect(hits['/challenge']).toBe(1);
    } finally { await session.close(); }
  });

  it('429 with Retry-After → waits, retries once and succeeds', async () => {
    const session = await fetcher.open('t', {});
    try {
      const snap = await session.goto(`${base}/rate-limited`, 'detail');
      expect(snap.html).toContain('notice ok');
      expect(hits['/rate-limited']).toBe(2);
    } finally { await session.close(); }
  });

  it('429 asking to wait longer than the cap → gives the site up at once (no long sleep)', async () => {
    const session = await fetcher.open('t', {});
    try {
      await expect(session.goto(`${base}/rate-limited-long`, 'detail')).rejects.toThrow(/retry after 3600s/);
      expect(hits['/rate-limited-long']).toBe(1);
    } finally { await session.close(); }
  });

  it('403 → one retry, then blocked', async () => {
    const session = await fetcher.open('t', {});
    try {
      await expect(session.goto(`${base}/forbidden`, 'listing')).rejects.toBeInstanceOf(SiteBlockedError);
      expect(hits['/forbidden']).toBe(2);
    } finally { await session.close(); }
  });
});
