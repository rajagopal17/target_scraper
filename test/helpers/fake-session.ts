import type { BudgetGuard } from '../../src/core/budget.js';
import { NavigationError, SiteBlockedError } from '../../src/core/errors.js';
import type { DownloadedFile, Fetcher, NetworkLog, OpenOptions, PageKind, PageSnapshot, SiteSession } from '../../src/browser/types.js';
import { detectChallenge } from '../../src/browser/challenge.js';
import { DownloadTooLargeError } from '../../src/browser/download.js';
import { parseHtml, safeQuery } from '../../src/extract/dom.js';
import { absolutize } from '../../src/extract/url.js';

export type FakePage =
  | string
  | {
    html?: string; status?: number; json?: unknown; text?: string; binary?: Buffer; contentType?: string; title?: string; afterFill?: string;
    /** File returned by clickDownload() when the clicked element exists on this page. */
    download?: { filename: string; data: Buffer };
    /** URL whose page replaces this one after scroll() (infinite-scroll listings). */
    afterScroll?: string;
  };

/** In-memory SiteSession over a url → page map. Mimics budget consumption and challenge detection of the real fetcher. */
export class FakeSiteSession implements SiteSession {
  current: PageSnapshot | null = null;
  readonly log: { op: string; url?: string; selector?: string; kind?: PageKind }[] = [];
  readonly filled: Record<string, string> = {};
  closed = false;
  constructor(
    readonly siteId: string,
    public pages: Record<string, FakePage>,
    private readonly budget?: BudgetGuard,
    public network: NetworkLog = { entries: [] },
  ) {}

  private lookup(url: string): FakePage | undefined {
    return this.pages[url] ?? this.pages[url.replace(/#.*$/, '')] ?? this.pages[url.replace(/\/$/, '')];
  }

  private load(url: string): PageSnapshot {
    const p = this.lookup(url);
    if (p === undefined) throw new NavigationError(`fake: no page for ${url}`, 404);
    const page = typeof p === 'string' ? { html: p } : p;
    const status = page.status ?? 200;
    if (status === 403 || status === 429) throw new SiteBlockedError(`HTTP ${status} at ${url}`, 'http_status');
    if (status >= 500) throw new NavigationError(`HTTP ${status}`, status);
    const html = page.html ?? '';
    const title = page.title ?? (/<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? '');
    const snap: PageSnapshot = { url, finalUrl: url, status, html, title, fetchedAt: new Date().toISOString() };
    const marker = detectChallenge(html, title);
    if (marker) throw new SiteBlockedError(`bot challenge at ${url}`, 'challenge');
    this.current = snap;
    return snap;
  }

  async goto(url: string, kind: PageKind): Promise<PageSnapshot> {
    this.budget?.consume(kind === 'listing' ? 'listingPage' : 'detailPage');
    this.log.push({ op: 'goto', url, kind });
    return this.load(url);
  }

  async snapshot(): Promise<PageSnapshot> {
    if (!this.current) throw new NavigationError('fake: no current page');
    return this.current;
  }

  private find(selector: string): Element | null {
    if (!this.current) return null;
    const sel = selector.startsWith('text=') ? null : selector;
    const doc = parseHtml(this.current.html, this.current.finalUrl);
    if (!sel) {
      const text = selector.slice(5).replace(/^["']|["']$/g, '').toLowerCase();
      return [...doc.querySelectorAll('a, button')].find((e) => (e.textContent ?? '').toLowerCase().includes(text)) ?? null;
    }
    return safeQuery(doc, sel);
  }

  async click(selector: string, opts: { kind?: PageKind } = {}): Promise<PageSnapshot> {
    if (opts.kind) this.budget?.consume(opts.kind === 'listing' ? 'listingPage' : 'detailPage');
    this.log.push({ op: 'click', selector });
    const el = this.find(selector);
    if (!el) throw new NavigationError(`fake: selector not found ${selector}`);
    const href = absolutize(el.getAttribute('href') ?? el.getAttribute('data-href'), this.current!.finalUrl);
    if (href) return this.load(href);
    const cur = this.current && this.lookup(this.current.url);
    if (cur && typeof cur !== 'string' && cur.afterFill) return this.load(cur.afterFill);
    return this.current!;
  }

  async scroll(selector: string): Promise<PageSnapshot> {
    this.budget?.consume('listingPage');
    this.log.push({ op: 'scroll', selector });
    const cur = this.current && this.lookup(this.current.url);
    if (cur && typeof cur !== 'string' && cur.afterScroll) return this.load(cur.afterScroll);
    return this.current!;
  }

  async fill(selector: string, value: string): Promise<void> {
    if (!this.find(selector)) throw new NavigationError(`fake: selector not found ${selector}`);
    this.filled[selector] = value;
    this.log.push({ op: 'fill', selector });
  }

  async press(selector: string): Promise<void> {
    this.log.push({ op: 'press', selector });
  }

  async waitFor(selector: string): Promise<boolean> {
    return !!this.find(selector);
  }

  async exists(selector: string): Promise<boolean> {
    return !!this.find(selector);
  }

  async fetchJson(url: string): Promise<unknown> {
    this.log.push({ op: 'fetchJson', url });
    const p = this.lookup(url);
    if (!p || typeof p === 'string' || p.json === undefined) throw new NavigationError(`fake: no json for ${url}`, 404);
    return p.json;
  }

  async fetchText(url: string): Promise<{ status: number; text: string; contentType: string }> {
    this.log.push({ op: 'fetchText', url });
    const p = this.lookup(url);
    if (p === undefined) return { status: 404, text: '', contentType: 'text/plain' };
    if (typeof p === 'string') return { status: 200, text: p, contentType: 'text/html' };
    return { status: p.status ?? 200, text: p.text ?? p.html ?? '', contentType: p.contentType ?? 'text/html' };
  }

  async download(url: string, maxBytes: number): Promise<Buffer> {
    this.log.push({ op: 'download', url });
    const p = this.lookup(url);
    if (!p || typeof p === 'string' || !p.binary) throw new NavigationError(`fake: no binary for ${url}`, 404);
    if (p.binary.length > maxBytes) throw new Error(`download exceeds ${maxBytes} bytes`);
    return p.binary;
  }

  async clickDownload(selector: string, maxBytes: number): Promise<DownloadedFile> {
    this.log.push({ op: 'clickDownload', selector });
    if (!this.find(selector)) throw new NavigationError(`fake: selector not found ${selector}`);
    const cur = this.current && this.lookup(this.current.url);
    const dl = cur && typeof cur !== 'string' ? cur.download : undefined;
    if (!dl) throw new NavigationError('fake: click did not start a download');
    if (dl.data.length > maxBytes) throw new DownloadTooLargeError(maxBytes);
    return dl;
  }

  captureNetwork(): NetworkLog {
    return this.network;
  }

  async storageState() {
    return { cookies: [], origins: [] };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeFetcher implements Fetcher {
  readonly sessions: FakeSiteSession[] = [];
  /** OpenOptions of every open() call, in order (lets tests check what the orchestrator passes). */
  readonly openOptions: OpenOptions[] = [];
  constructor(public pages: Record<string, FakePage>, public network: NetworkLog = { entries: [] },
    private readonly onOpen?: (siteId: string) => void) {}
  async open(siteId: string, opts: OpenOptions): Promise<SiteSession> {
    this.onOpen?.(siteId);
    this.openOptions.push(opts);
    const s = new FakeSiteSession(siteId, this.pages, opts.budget, this.network);
    this.sessions.push(s);
    return s;
  }
  async close(): Promise<void> { /* noop */ }
  async healthy(): Promise<boolean> { return true; }
}
