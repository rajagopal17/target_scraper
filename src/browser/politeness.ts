/** Random delay in [min,max] between consecutive requests to the same host. Clock + sleep injectable. */
export class Politeness {
  private readonly last = new Map<string, number>();
  constructor(
    private readonly delayMs: [number, number],
    private readonly clock: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly random: () => number = Math.random,
  ) {}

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
