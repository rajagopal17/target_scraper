import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { detectChallenge } from '../../src/browser/challenge.js';
import { downloadCapped, DownloadTooLargeError } from '../../src/browser/download.js';
import { parseRetryAfter, Politeness } from '../../src/browser/politeness.js';
import { Robots } from '../../src/browser/robots.js';
import { SiteBlockedError } from '../../src/core/errors.js';
import { FakeSiteSession } from '../helpers/fake-session.js';

describe('politeness (F7)', () => {
  it('applies a random delay in range between consecutive requests to the same host (fake clock)', async () => {
    let now = 0;
    const slept: number[] = [];
    const p = new Politeness([2000, 3000], () => now, async (ms) => { slept.push(ms); now += ms; }, () => 0.5);
    await p.wait('https://a.org/1');
    expect(slept).toEqual([]);
    await p.wait('https://a.org/2');
    expect(slept).toEqual([2500]);
    now += 10_000;
    await p.wait('https://a.org/3');
    expect(slept).toEqual([2500]);
    await p.wait('https://b.org/1');
    expect(slept).toEqual([2500]);
  });
});

describe('rate-limit handling (HTTP 429)', () => {
  it('slowDown() doubles the delay range for later requests, with a floor and a cap', async () => {
    let now = 0;
    const slept: number[] = [];
    const p = new Politeness([2000, 3000], () => now, async (ms) => { slept.push(ms); now += ms; }, () => 0);
    expect(p.slowDown()).toEqual([4000, 6000]);
    await p.wait('https://a.org/1');
    await p.wait('https://a.org/2');
    expect(slept).toEqual([4000]);
    expect(p.slowDown(2, 10_000)).toEqual([8000, 10_000]);
    expect(p.slowDown(2, 10_000)).toEqual([10_000, 10_000]);
    expect(new Politeness([0, 0]).slowDown()).toEqual([1000, 1000]); // zero delay still backs off
  });

  it('parses Retry-After as seconds or an HTTP date', async () => {
    const now = Date.parse('2026-12-11T10:00:00Z');
    expect(parseRetryAfter('45', now)).toBe(45_000);
    expect(parseRetryAfter('Fri, 11 Dec 2026 10:01:30 GMT', now)).toBe(90_000);
    expect(parseRetryAfter('Fri, 11 Dec 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter(undefined, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });
});

describe('robots.txt (F7)', () => {
  const r = Robots.parse(`User-agent: *\nDisallow: /private\nAllow: /private/public\nDisallow: /*.json$\n\nUser-agent: badbot\nDisallow: /\nSitemap: https://x.org/sitemap.xml`);
  it('applies longest-match allow/disallow', async () => {
    expect(r.isAllowed('https://x.org/private/a', 'target_scraper/1.0')).toBe(false);
    expect(r.isAllowed('https://x.org/private/public/a', 'target_scraper/1.0')).toBe(true);
    expect(r.isAllowed('https://x.org/data.json', 'target_scraper/1.0')).toBe(false);
    expect(r.isAllowed('https://x.org/data.json?x=1', 'target_scraper/1.0')).toBe(true);
    expect(r.isAllowed('https://x.org/', 'badbot/2')).toBe(false);
    expect(r.sitemaps).toEqual(['https://x.org/sitemap.xml']);
  });
});

describe('bot challenge detection (F7)', () => {
  it.each([
    ['<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>', ''],
    ['<form id="challenge-form"></form>', ''],
    ['<p>Please verify you are human</p>', ''],
    ['<p>x</p>', 'Just a moment...'],
  ])('detects %s', (html, title) => expect(detectChallenge(html, title)).not.toBeNull());

  it('ignores normal pages', () => expect(detectChallenge('<main>Consulting</main>', 'Consulting')).toBeNull());

  it('detects a CAPTCHA wall that has a widget and little else', async () => {
    const wall = '<body><p>Please complete the check to continue.</p><div class="g-recaptcha" data-sitekey="k"></div></body>';
    expect(detectChallenge(wall, 'Notice')).not.toBeNull();
  });

  it('ignores a CAPTCHA widget guarding one button on a content page (UNGM "Download all documents")', async () => {
    const body = '<p>RFQ/466/2026 Provision of internet services. Deadline on: 15-Dec-2026. Reference: RFQ/466.</p>'.repeat(20);
    const html = `<body><main>${body}</main><form action="/Public/Notice/DownloadAllDocuments"><input type="submit" value="Download all documents">`
      + `<div id="recaptcha" class="g-recaptcha" data-sitekey="k" data-size="invisible"></div></form>`
      + `<iframe src="https://www.recaptcha.net/recaptcha/api2/anchor?size=invisible"></iframe></body>`;
    expect(detectChallenge(html, 'RFQ/466/2026 PROVISION OF INTERNET SERVICES')).toBeNull();
  });

  it('still detects interstitial markers on a long page', async () => {
    const long = '<p>lorem ipsum dolor sit amet</p>'.repeat(100);
    expect(detectChallenge(`${long}<form id="challenge-form"></form>`, '')).not.toBeNull();
  });

  it('a challenge fixture raises SiteBlockedError (no bypass attempted)', async () => {
    const s = new FakeSiteSession('x', { 'https://x.org/': { html: '<div class="g-recaptcha"></div>', title: 'Security check' } });
    await expect(s.goto('https://x.org/', 'listing')).rejects.toBeInstanceOf(SiteBlockedError);
  });
});

describe('capped download (F7/F12)', () => {
  const serve = (handler: http.RequestListener) => new Promise<{ url: string; close: () => void }>((resolve) => {
    const srv = http.createServer(handler).listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/f.pdf`, close: () => srv.close() });
    });
  });

  it('downloads small files into memory', async () => {
    const s = await serve((_q, res) => res.end(Buffer.alloc(100, 1)));
    try {
      expect((await downloadCapped(s.url, 1000)).length).toBe(100);
    } finally { s.close(); }
  });

  it('aborts above maxBytes (declared length)', async () => {
    const s = await serve((_q, res) => { res.setHeader('content-length', '5000'); res.end(Buffer.alloc(5000)); });
    try {
      await expect(downloadCapped(s.url, 1000)).rejects.toBeInstanceOf(DownloadTooLargeError);
    } finally { s.close(); }
  });

  it('aborts above maxBytes while streaming (no content-length)', async () => {
    const s = await serve((_q, res) => { res.write(Buffer.alloc(800)); res.write(Buffer.alloc(800)); res.end(); });
    try {
      await expect(downloadCapped(s.url, 1000)).rejects.toBeInstanceOf(DownloadTooLargeError);
    } finally { s.close(); }
  });
});
