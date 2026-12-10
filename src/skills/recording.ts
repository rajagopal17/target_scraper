import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PageKind, PageSnapshot, SiteSession } from '../browser/types.js';

/** Strip anything session-like from saved HTML (hidden token inputs, csrf metas, inline cookie strings). */
export function scrubHtml(html: string): string {
  return html
    .replace(/(<input[^>]*type=["']?hidden["']?[^>]*value=)["'][^"']*["']/gi, '$1""')
    .replace(/(<meta[^>]*name=["'](csrf[^"']*|_token)["'][^>]*content=)["'][^"']*["']/gi, '$1""')
    .replace(/(document\.cookie\s*=\s*)(["'`])[^"'`]*\2/gi, '$1""')
    .replace(/((?:set-)?cookie["']?\s*[:=]\s*)(["'])[^"']*\2/gi, '$1""');
}

/** Session decorator that keeps listing/detail snapshots so discovery / `record` can save fixtures. */
export class RecordingSession implements SiteSession {
  readonly listing: PageSnapshot[] = [];
  readonly detail: PageSnapshot[] = [];
  constructor(private readonly inner: SiteSession) {}
  get siteId() { return this.inner.siteId; }
  async goto(url: string, kind: PageKind) {
    const s = await this.inner.goto(url, kind);
    (kind === 'listing' ? this.listing : this.detail).push(s);
    return s;
  }
  async click(selector: string, opts?: { kind?: PageKind; timeoutMs?: number }) {
    const s = await this.inner.click(selector, opts);
    this.listing.push(s);
    return s;
  }
  snapshot() { return this.inner.snapshot(); }
  fill(s: string, v: string, o?: { timeoutMs?: number }) { return this.inner.fill(s, v, o); }
  press(s: string, k: string) { return this.inner.press(s, k); }
  waitFor(s: string, t?: number) { return this.inner.waitFor(s, t); }
  exists(s: string) { return this.inner.exists(s); }
  fetchJson(u: string, i?: Parameters<SiteSession['fetchJson']>[1]) { return this.inner.fetchJson(u, i); }
  fetchText(u: string) { return this.inner.fetchText(u); }
  download(u: string, m: number) { return this.inner.download(u, m); }
  scroll(s: string, o?: { timeoutMs?: number }) { return this.inner.scroll(s, o); }
  clickDownload(s: string, m: number, t?: number) { return this.inner.clickDownload(s, m, t); }
  captureNetwork() { return this.inner.captureNetwork(); }
  storageState() { return this.inner.storageState(); }
  close() { return this.inner.close(); }

  /** Saves listing page 1 (last listing snapshot before items) + up to 2 detail pages. */
  saveFixtures(dir: string, listingSnap?: PageSnapshot): string[] {
    mkdirSync(dir, { recursive: true });
    const saved: string[] = [];
    const write = (name: string, s: PageSnapshot) => {
      const file = path.join(dir, name);
      writeFileSync(file, `<!-- source: ${s.finalUrl} fetched ${s.fetchedAt} -->\n${scrubHtml(s.html)}`, 'utf8');
      saved.push(file.replace(/\\/g, '/'));
    };
    const l = listingSnap ?? this.listing[this.listing.length - 1];
    if (l) write('listing_p1.html', l);
    this.detail.slice(0, 2).forEach((d, i) => write(`detail_${i + 1}.html`, d));
    return saved;
  }
}
