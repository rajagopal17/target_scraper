/**
 * @org/target-scraper-client — tiny typed client for the target_scraper REST API (fetch-based, no deps).
 *
 * Guardrails built in: per-request timeout; retries with backoff (honouring Retry-After) for reads and for
 * 429/503 answers, never for a write that may have reached the server; refuses to send the key over plain
 * HTTP to anything but localhost unless `allowInsecureHttp` is set; every call carries an x-request-id.
 */
export interface Project12 {
  id: number | null; dedup_hash: string; project_name: string; location: string | null; sector: string | null;
  expertise: string | null; consultant_type: string | null; engagement_period_months: number | null;
  published_date: string | null; deadline: string | null; related_url: string; scraped_at: string;
}

export interface ProjectFilter {
  site?: string; status?: 'active' | 'expired' | 'all'; deadline_from?: string; deadline_to?: string;
  sector?: string; q?: string; limit?: number; offset?: number;
}

export type SelectFilter = Omit<ProjectFilter, 'limit' | 'offset'>;
export interface SelectRequest { prompt: string; filter?: SelectFilter; ids?: number[] }
export interface SelectBudget { dailyUsd: number; spent24hUsd: number; remainingUsd: number }
export interface SelectResult {
  matches: { id: number; score: 1 | 2 | 3; reason: string; project: Project12 }[];
  considered: number; usage: { input: number; output: number }; costUsd: number; model: string;
  budget: SelectBudget; requestId: string;
}
export interface SelectEstimate { rows: number; batches: number; inputTokens: number; outputTokens: number; usd: number | null; budget: SelectBudget }

export interface AttentionItem {
  id: number; kind: string; site_id: string | null; ref: string | null; message: string | null;
  created_at: string; resolved_at: string | null;
}

export class ScraperApiError extends Error {
  constructor(
    public readonly status: number, public readonly code: string, message: string,
    /** From Retry-After on 429/503, in milliseconds. */
    public readonly retryAfterMs: number | null = null,
    public readonly requestId: string | null = null,
  ) { super(message); }
}

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  /** Per attempt. Default 30 s. */
  timeoutMs?: number;
  /** Extra attempts after the first. Default 3. */
  retries?: number;
  /** Longest Retry-After the client will sleep for before giving up. Default 60 s. */
  maxRetryAfterMs?: number;
  /** Allow http:// to a non-loopback host (the key would travel in clear text). Default false. */
  allowInsecureHttp?: boolean;
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|host\.docker\.internal|[a-z0-9-]+)$/i; // single-label = docker service name
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newRequestId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

function retryAfter(h: string | null): number | null {
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const t = Date.parse(h);
  return Number.isNaN(t) ? null : Math.max(0, t - Date.now());
}

export class TargetScraperClient {
  private readonly base: string;
  private readonly f: typeof fetch;
  constructor(private readonly o: ClientOptions) {
    const u = new URL(o.baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('baseUrl must be http(s)');
    if (u.protocol === 'http:' && !LOOPBACK.test(u.hostname) && !o.allowInsecureHttp) {
      throw new Error(`refusing to send the API key over plain HTTP to ${u.hostname}; use https or set allowInsecureHttp`);
    }
    if (!o.apiKey) throw new Error('apiKey is required');
    this.base = o.baseUrl.replace(/\/+$/, '') + '/api/v1';
    this.f = o.fetchImpl ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown, raw = false, timeoutMs = this.o.timeoutMs ?? 30_000): Promise<T> {
    const retries = this.o.retries ?? 3;
    const idempotent = method === 'GET' || method === 'HEAD';
    const requestId = newRequestId();
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.f(this.base + path, {
          method,
          headers: {
            'x-api-key': this.o.apiKey, 'x-request-id': requestId, accept: raw ? 'text/csv' : 'application/json',
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error', // never replay the key to wherever a redirect points
        });
      } catch (e) {
        // A write may already have reached the server; only reads are safe to resend after a network error.
        if (idempotent && attempt < retries) { await sleep(this.backoff(attempt)); continue; }
        throw new ScraperApiError(0, (e as Error).name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', (e as Error).message, null, requestId);
      }
      if (res.ok) return (raw ? res.text() : res.json()) as Promise<T>;

      let code = 'HTTP_ERROR';
      let message = res.statusText;
      try { const j = await res.json() as { error?: { code: string; message: string } }; code = j.error?.code ?? code; message = j.error?.message ?? message; } catch { /* ignore */ }
      const wait = retryAfter(res.headers.get('retry-after'));
      // 429/503 mean the server refused before doing anything, so even writes may be retried.
      const retryable = RETRY_STATUS.has(res.status) && (idempotent || res.status === 429 || res.status === 503);
      if (retryable && attempt < retries && (wait ?? 0) <= (this.o.maxRetryAfterMs ?? 60_000)) {
        await sleep(wait ?? this.backoff(attempt));
        continue;
      }
      throw new ScraperApiError(res.status, code, message, wait, res.headers.get('x-request-id') ?? requestId);
    }
  }

  private backoff(attempt: number): number {
    return Math.min(8_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
  }

  private qs(f: object = {}): string {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null) p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : '';
  }

  health() { return this.req<{ status: string; db: string; browser: string; version: string }>('GET', '/health'); }
  runNow(opts: { siteIds?: string[]; dryRun?: boolean; force?: boolean } = {}) { return this.req<{ runId: string }>('POST', '/runs', opts); }
  listRuns(limit = 20) { return this.req<Record<string, unknown>[]>('GET', `/runs${this.qs({ limit })}`); }
  getRun(id: string) { return this.req<Record<string, unknown>>('GET', `/runs/${encodeURIComponent(id)}`); }
  listProjects(f: ProjectFilter = {}) { return this.req<{ items: Project12[]; total: number }>('GET', `/projects${this.qs(f)}`); }
  /** "Ask AI": projects matching a free-text need (needs a run-scope key; spends LLM tokens). Not retried on network errors. */
  selectProjects(r: SelectRequest, { timeoutMs = 200_000 } = {}) {
    return this.req<SelectResult>('POST', '/projects/select', r, false, timeoutMs);
  }
  /** Cost estimate for selectProjects without calling the model (read scope). */
  estimateSelect(r: Omit<SelectRequest, 'prompt'> & { prompt?: string }) { return this.req<SelectEstimate>('POST', '/projects/select/estimate', r); }
  exportCsv(f: ProjectFilter = {}) { return this.req<string>('GET', `/projects/export${this.qs({ ...f, format: 'csv' })}`, undefined, true); }
  getAttention(resolved = false) { return this.req<AttentionItem[]>('GET', `/attention${this.qs({ resolved })}`); }
  approveSkill(siteId: string, version: number, approvedBy: string, notes?: string) {
    return this.req<{ ok: true }>('POST', `/skills/${encodeURIComponent(siteId)}/${version}/approve`, { approvedBy, notes });
  }

  /** Poll until the run leaves `running` (host-side convenience). */
  async waitForRun(id: string, { intervalMs = 5000, timeoutMs = 3_900_000 } = {}): Promise<Record<string, unknown>> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.getRun(id);
      if (r.status !== 'running') return r;
      if (Date.now() > end) throw new Error(`run ${id} still running after ${timeoutMs} ms`);
      await new Promise((res) => setTimeout(res, intervalMs));
    }
  }
}
