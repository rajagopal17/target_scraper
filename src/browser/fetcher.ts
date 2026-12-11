import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { existsSync } from 'node:fs';
import type { BudgetGuard } from '../core/budget.js';
import { NavigationError, RobotsDisallowedError, SiteBlockedError, BudgetExceededError } from '../core/errors.js';
import type { Logger } from '../log/logger.js';
import type { StorageState } from '../security/session-store.js';
import { detectChallenge } from './challenge.js';
import { downloadCapped, DownloadTooLargeError } from './download.js';
import { parseRetryAfter, Politeness } from './politeness.js';
import { Robots } from './robots.js';
import type { DownloadedFile, Fetcher, NetworkLog, OpenOptions, PageKind, PageSnapshot, SiteSession } from './types.js';

export interface FetcherOptions {
  userAgent: string;
  requestDelayMs: [number, number];
  navTimeoutMs?: number;
  retryDelaysMs?: number[];
  /** Minimum wait before the single retry after HTTP 403/429 (default 30 s). */
  blockedRetryDelayMs?: number;
  /** Longest Retry-After we will honour; a site asking for more is given up for this run (default 120 s). */
  maxBlockedRetryDelayMs?: number;
  headless?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Chromium headless; one browser per run, one context + one page per site. */
export class PlaywrightFetcher implements Fetcher {
  private browser: Browser | null = null;
  private readonly robotsCache = new Map<string, Robots>();

  constructor(private readonly o: FetcherOptions, private readonly logger: Logger) {}

  private async getBrowser(): Promise<Browser> {
    if (!this.browser) this.browser = await chromium.launch({ headless: this.o.headless ?? true });
    return this.browser;
  }

  async open(siteId: string, opts: OpenOptions = {}): Promise<SiteSession> {
    const browser = await this.getBrowser();
    const context = await browser.newContext({
      userAgent: this.o.userAgent,
      storageState: (opts.storageState ?? undefined) as never,
      acceptDownloads: !!opts.acceptDownloads,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(this.o.navTimeoutMs ?? 30_000);
    const session = new PlaywrightSiteSession(siteId, context, page, this, opts);
    await context.route('**/*', async (route) => {
      const req = route.request();
      const t = req.resourceType();
      if (t === 'image' || t === 'font' || t === 'media') return route.abort();
      // robots.txt is checked on every main-frame navigation hop (incl. redirects), before the request is sent
      if (opts.respectRobots && req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        const robots = await this.robotsFor(req.url(), context);
        if (!robots.isAllowed(req.url(), this.o.userAgent)) {
          session.robotsBlocked = req.url();
          return route.abort('blockedbyclient');
        }
      }
      return route.continue();
    });
    return session;
  }

  async robotsFor(url: string, context: BrowserContext): Promise<Robots> {
    const origin = new URL(url).origin;
    let r = this.robotsCache.get(origin);
    if (r) return r;
    try {
      const res = await context.request.get(`${origin}/robots.txt`, { timeout: 15_000 });
      const isText = !/html/i.test(res.headers()['content-type'] ?? '');
      r = res.ok() && isText ? Robots.parse(await res.text()) : Robots.allowAll();
    } catch {
      r = Robots.allowAll();
    }
    this.robotsCache.set(origin, r);
    return r;
  }

  get options(): FetcherOptions { return this.o; }
  get log(): Logger { return this.logger; }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => undefined);
    this.browser = null;
  }

  async healthy(): Promise<boolean> {
    try {
      return existsSync(chromium.executablePath());
    } catch {
      return false;
    }
  }
}

class PlaywrightSiteSession implements SiteSession {
  private readonly politeness: Politeness;
  private readonly sleep: (ms: number) => Promise<void>;
  private network: NetworkLog | null = null;
  private readonly budget?: BudgetGuard;
  /** Set by the context route when a navigation hop (e.g. a redirect target) is disallowed by robots.txt. */
  robotsBlocked: string | null = null;

  constructor(
    readonly siteId: string,
    private readonly context: BrowserContext,
    readonly page: Page,
    private readonly fetcher: PlaywrightFetcher,
    private readonly opts: OpenOptions,
  ) {
    this.sleep = fetcher.options.sleep ?? sleepDefault;
    this.politeness = new Politeness(opts.requestDelayMs ?? fetcher.options.requestDelayMs, Date.now, this.sleep);
    this.budget = opts.budget;
  }

  private get signal(): AbortSignal | undefined {
    return this.opts.signal ?? this.budget?.signal;
  }

  private async checkRobots(url: string): Promise<void> {
    if (!this.opts.respectRobots) return;
    const robots = await this.fetcher.robotsFor(url, this.context);
    if (!robots.isAllowed(url, this.fetcher.options.userAgent)) {
      this.fetcher.log.info({ siteId: this.siteId, url }, 'robots.txt disallows; skipping');
      throw new RobotsDisallowedError(url);
    }
  }

  /** Follow redirects with HEAD (no auto-follow) and check robots.txt on every hop before the browser requests it. */
  private async checkRedirectChain(url: string): Promise<void> {
    if (!this.opts.respectRobots) return;
    let cur = url;
    for (let hop = 0; hop < 5; hop++) {
      let res;
      try {
        res = await this.context.request.fetch(cur, { method: 'HEAD', maxRedirects: 0, timeout: 15_000 });
      } catch {
        return; // HEAD unsupported/unreachable: the post-navigation chain check still applies
      }
      const loc = res.headers().location;
      if (res.status() < 300 || res.status() >= 400 || !loc) return;
      cur = new URL(loc, cur).toString();
      await this.checkRobots(cur);
    }
  }

  async snapshot(requestedUrl?: string, status = 200): Promise<PageSnapshot> {
    const html = await this.page.content();
    const title = await this.page.title().catch(() => '');
    return { url: requestedUrl ?? this.page.url(), finalUrl: this.page.url(), status, html, title, fetchedAt: new Date().toISOString() };
  }

  private assertNotChallenged(snap: PageSnapshot): void {
    const marker = detectChallenge(snap.html, snap.title);
    if (marker) throw new SiteBlockedError(`bot challenge detected at ${snap.finalUrl} (${marker})`, 'challenge');
  }

  async goto(url: string, kind: PageKind): Promise<PageSnapshot> {
    await this.checkRobots(url);
    await this.checkRedirectChain(url);
    this.budget?.consume(kind === 'listing' ? 'listingPage' : 'detailPage');
    const delays = this.fetcher.options.retryDelaysMs ?? [2000, 8000];
    let attempt = 0;
    let blockedRetried = false;
    for (;;) {
      await this.politeness.wait(url, this.signal);
      this.robotsBlocked = null;
      try {
        const resp = await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.fetcher.options.navTimeoutMs ?? 30_000 });
        await this.page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        // backstop: never use content reached through a disallowed redirect hop
        for (let r = resp?.request() ?? null; r; r = r.redirectedFrom()) await this.checkRobots(r.url());
        await this.checkRobots(this.page.url());
        const status = resp?.status() ?? 200;
        if (status === 403 || status === 429) {
          if (!blockedRetried) {
            blockedRetried = true;
            const minWait = this.fetcher.options.blockedRetryDelayMs ?? 30_000;
            const maxWait = this.fetcher.options.maxBlockedRetryDelayMs ?? 120_000;
            const retryAfterMs = parseRetryAfter(resp?.headers()['retry-after']);
            if (retryAfterMs !== null && retryAfterMs > maxWait) {
              throw new SiteBlockedError(`HTTP ${status} at ${url}: site asks to retry after ${Math.round(retryAfterMs / 1000)}s (> ${Math.round(maxWait / 1000)}s); giving up for this run`, 'http_status');
            }
            const wait = Math.max(minWait, retryAfterMs ?? 0);
            // rate limited: space out every later request in this session too, not just this one
            const delay = status === 429 ? this.politeness.slowDown() : this.politeness.currentDelayMs;
            this.fetcher.log.warn({ siteId: this.siteId, url, status, retryAfterMs, waitMs: wait, requestDelayMs: delay }, 'HTTP blocked; retrying once');
            await this.sleep(wait);
            continue;
          }
          throw new SiteBlockedError(`HTTP ${status} at ${url}`, 'http_status');
        }
        if (status >= 500) throw new NavigationError(`HTTP ${status} at ${url}`, status);
        const snap = await this.snapshot(url, status);
        this.assertNotChallenged(snap);
        return snap;
      } catch (e) {
        if (this.robotsBlocked) {
          this.fetcher.log.info({ siteId: this.siteId, url: this.robotsBlocked }, 'robots.txt disallows navigation target; skipping');
          throw new RobotsDisallowedError(this.robotsBlocked);
        }
        if (e instanceof SiteBlockedError || e instanceof BudgetExceededError || e instanceof RobotsDisallowedError) throw e;
        if (this.signal?.aborted) throw this.signal.reason ?? e;
        if (this.budget ? !this.budget.canConsume('retry') : attempt >= delays.length) {
          throw new NavigationError(`navigation to ${url} failed: ${(e as Error).message}`);
        }
        this.budget?.consume('retry');
        await this.sleep(delays[Math.min(attempt, delays.length - 1)]);
        attempt++;
      }
    }
  }

  async click(selector: string, opts: { kind?: PageKind; timeoutMs?: number } = {}): Promise<PageSnapshot> {
    if (opts.kind) this.budget?.consume(opts.kind === 'listing' ? 'listingPage' : 'detailPage');
    await this.politeness.wait(this.page.url(), this.signal);
    this.robotsBlocked = null;
    await this.page.locator(selector).first().click({ timeout: opts.timeoutMs ?? 15_000 });
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    if (this.robotsBlocked) throw new RobotsDisallowedError(this.robotsBlocked);
    await this.page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
    const snap = await this.snapshot();
    this.assertNotChallenged(snap);
    return snap;
  }

  async scroll(itemSelector: string, opts: { timeoutMs?: number } = {}): Promise<PageSnapshot> {
    this.budget?.consume('listingPage');
    await this.politeness.wait(this.page.url(), this.signal);
    const items = this.page.locator(itemSelector);
    const before = await items.count();
    await items.last().scrollIntoViewIfNeeded().catch(() => undefined);
    await this.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    // the next batch arrives by XHR after the scroll event: wait for the list to grow, not for network idle
    await this.page.waitForFunction(([sel, n]) => document.querySelectorAll(sel as string).length > (n as number),
      [itemSelector, before] as const, { timeout: opts.timeoutMs ?? 15_000 }).catch(() => undefined);
    const snap = await this.snapshot();
    this.assertNotChallenged(snap);
    return snap;
  }

  async fill(selector: string, value: string, opts: { timeoutMs?: number } = {}): Promise<void> {
    await this.page.locator(selector).first().fill(value, { timeout: opts.timeoutMs ?? 15_000 });
  }

  async press(selector: string, key: string): Promise<void> {
    await this.page.locator(selector).first().press(key);
  }

  async waitFor(selector: string, timeoutMs = 15_000): Promise<boolean> {
    try {
      await this.page.locator(selector).first().waitFor({ state: 'attached', timeout: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  async exists(selector: string): Promise<boolean> {
    return (await this.page.locator(selector).count()) > 0;
  }

  async fetchJson(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<unknown> {
    await this.checkRobots(url);
    await this.politeness.wait(url, this.signal);
    const res = await this.page.request.fetch(url, { method: init.method ?? 'GET', headers: init.headers, data: init.body, timeout: 30_000 });
    if (res.status() === 403 || res.status() === 429) throw new SiteBlockedError(`HTTP ${res.status()} at ${url}`, 'http_status');
    if (!res.ok()) throw new NavigationError(`HTTP ${res.status()} at ${url}`, res.status());
    return res.json();
  }

  async fetchText(url: string): Promise<{ status: number; text: string; contentType: string }> {
    await this.politeness.wait(url, this.signal);
    const res = await this.page.request.get(url, { timeout: 30_000 });
    return { status: res.status(), text: await res.text(), contentType: res.headers()['content-type'] ?? '' };
  }

  async download(url: string, maxBytes: number): Promise<Buffer> {
    await this.checkRobots(url);
    await this.politeness.wait(url, this.signal);
    const cookies = await this.context.cookies(url);
    const headers: Record<string, string> = { 'user-agent': this.fetcher.options.userAgent };
    if (cookies.length) headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    return downloadCapped(url, maxBytes, { headers, signal: this.signal });
  }

  async clickDownload(selector: string, maxBytes: number, timeoutMs = 60_000): Promise<DownloadedFile> {
    await this.politeness.wait(this.page.url(), this.signal);
    const [dl] = await Promise.all([
      this.page.waitForEvent('download', { timeout: timeoutMs }),
      this.page.locator(selector).first().click({ timeout: timeoutMs }),
    ]);
    try {
      const stream = await dl.createReadStream();
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += (chunk as Buffer).length;
        if (total > maxBytes) { stream.destroy(); throw new DownloadTooLargeError(maxBytes); }
        chunks.push(chunk as Buffer);
      }
      return { filename: dl.suggestedFilename(), data: Buffer.concat(chunks) };
    } finally {
      await dl.delete().catch(() => undefined);
    }
  }

  captureNetwork(): NetworkLog {
    if (this.network) return this.network;
    const log: NetworkLog = { entries: [] };
    this.network = log;
    this.page.on('response', (r) => {
      const type = r.request().resourceType();
      const ct = r.headers()['content-type'] ?? '';
      if ((type !== 'xhr' && type !== 'fetch') || !ct.includes('json')) return;
      r.json().then((body) => {
        if (log.entries.length < 200) log.entries.push({ url: r.url(), status: r.status(), contentType: ct, body });
      }).catch(() => undefined);
    });
    return log;
  }

  async storageState(): Promise<StorageState> {
    return (await this.context.storageState()) as unknown as StorageState;
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }
}
