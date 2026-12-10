/**
 * @org/target-scraper-client — tiny typed client for the target_scraper REST API (fetch-based, no deps).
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

export interface AttentionItem {
  id: number; kind: string; site_id: string | null; ref: string | null; message: string | null;
  created_at: string; resolved_at: string | null;
}

export class ScraperApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

export interface ClientOptions { baseUrl: string; apiKey: string; fetchImpl?: typeof fetch; }

export class TargetScraperClient {
  private readonly base: string;
  private readonly f: typeof fetch;
  constructor(private readonly o: ClientOptions) {
    this.base = o.baseUrl.replace(/\/+$/, '') + '/api/v1';
    this.f = o.fetchImpl ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown, raw = false): Promise<T> {
    const res = await this.f(this.base + path, {
      method,
      headers: { 'x-api-key': this.o.apiKey, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let message = res.statusText;
      try { const j = await res.json() as { error?: { code: string; message: string } }; code = j.error?.code ?? code; message = j.error?.message ?? message; } catch { /* ignore */ }
      throw new ScraperApiError(res.status, code, message);
    }
    return (raw ? res.text() : res.json()) as Promise<T>;
  }

  private qs(f: object = {}): string {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== null) p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : '';
  }

  health() { return this.req<{ status: string; db: string; browser: string; version: string }>('GET', '/health'); }
  runNow(opts: { siteIds?: string[]; dryRun?: boolean; force?: boolean } = {}) { return this.req<{ runId: string }>('POST', '/runs', opts); }
  getRun(id: string) { return this.req<Record<string, unknown>>('GET', `/runs/${encodeURIComponent(id)}`); }
  listProjects(f: ProjectFilter = {}) { return this.req<{ items: Project12[]; total: number }>('GET', `/projects${this.qs(f)}`); }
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
