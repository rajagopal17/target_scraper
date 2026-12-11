import type { StorageState } from '../security/session-store.js';

export interface PageSnapshot {
  url: string;
  finalUrl: string;
  status: number;
  html: string;
  title: string;
  fetchedAt: string;
}

export interface NetworkEntry { url: string; status: number; contentType: string; body: unknown; }
export interface NetworkLog { entries: NetworkEntry[]; }

export type PageKind = 'listing' | 'detail';

export interface DownloadedFile { filename: string; data: Buffer; }

/** One tab per site. Implemented by Playwright (prod) and FakeSiteSession (tests). */
export interface SiteSession {
  readonly siteId: string;
  goto(url: string, kind: PageKind): Promise<PageSnapshot>;
  /** Re-read the current page without navigating (after clicks / waits). */
  snapshot(): Promise<PageSnapshot>;
  click(selector: string, opts?: { kind?: PageKind; timeoutMs?: number }): Promise<PageSnapshot>;
  /** Scroll to the bottom (infinite-scroll listings) and wait until more `itemSelector` matches appear (or timeout); one listing page. */
  scroll(itemSelector: string, opts?: { timeoutMs?: number }): Promise<PageSnapshot>;
  fill(selector: string, value: string, opts?: { timeoutMs?: number }): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  waitFor(selector: string, timeoutMs?: number): Promise<boolean>;
  exists(selector: string): Promise<boolean>;
  fetchJson(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<unknown>;
  fetchText(url: string): Promise<{ status: number; text: string; contentType: string }>;
  download(url: string, maxBytes: number): Promise<Buffer>;
  /** Click an element that triggers a browser download; returns the file in memory (needs OpenOptions.acceptDownloads). */
  clickDownload(selector: string, maxBytes: number, timeoutMs?: number): Promise<DownloadedFile>;
  captureNetwork(): NetworkLog;
  storageState(): Promise<StorageState>;
  close(): Promise<void>;
}

export interface OpenOptions {
  storageState?: StorageState | null;
  budget?: import('../core/budget.js').BudgetGuard;
  respectRobots?: boolean;
  /** Allow click-triggered downloads (csv_feed sites only). */
  acceptDownloads?: boolean;
  signal?: AbortSignal;
  /** Per-site delay between requests to one host; falls back to the fetcher's default. */
  requestDelayMs?: [number, number];
}

export interface Fetcher {
  open(siteId: string, opts: OpenOptions): Promise<SiteSession>;
  close(): Promise<void>;
  healthy(): Promise<boolean>;
}
