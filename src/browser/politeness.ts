/** Random delay in [min,max] between consecutive requests to the same host. Clock + sleep injectable. */
export class Politeness {
  private readonly last = new Map<string, number>();
  private delayMs: [number, number];
  constructor(
    delayMs: [number, number],
    private readonly clock: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly random: () => number = Math.random,
  ) {
    this.delayMs = [delayMs[0], delayMs[1]];
  }

  get currentDelayMs(): [number, number] {
    return [this.delayMs[0], this.delayMs[1]];
  }

  /** The site pushed back (HTTP 429): multiply the delay range for the rest of this session, capped at maxMs. */
  slowDown(factor = 2, maxMs = 60_000, floorMs = 1_000): [number, number] {
    const [min, max] = this.delayMs;
    const nmin = Math.min(Math.max(min * factor, floorMs), maxMs);
    const nmax = Math.min(Math.max(max * factor, nmin), maxMs);
    this.delayMs = [nmin, nmax];
    return this.currentDelayMs;
  }

  async wait(url: string, signal?: AbortSignal): Promise<number> {
    let host: string;
    try { host = new URL(url).host; } catch { host = url; }
    const prev = this.last.get(host);
    let waited = 0;
    if (prev !== undefined) {
      const [min, max] = this.delayMs;
      const target = min + Math.floor(this.random() * (max - min + 1));
      const elapsed = this.clock() - prev;
      if (elapsed < target) {
        waited = target - elapsed;
        if (signal?.aborted) throw signal.reason;
        await this.sleep(waited);
      }
    }
    this.last.set(host, this.clock());
    return waited;
  }
}

/**
 * Parse an HTTP Retry-After value (delta-seconds or HTTP-date) into milliseconds from `now`.
 * Returns null when absent or unparseable; never negative.
 */
export function parseRetryAfter(value: string | undefined | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - now);
}
