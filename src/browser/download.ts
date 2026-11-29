import { ScraperError } from '../core/errors.js';

export class DownloadTooLargeError extends ScraperError {
  constructor(maxBytes: number) { super(`download exceeds ${maxBytes} bytes`, 'DOWNLOAD_TOO_LARGE'); }
}

/** Streams a response into memory and aborts as soon as `maxBytes` is exceeded. Never touches disk. */
export async function downloadCapped(
  url: string, maxBytes: number,
  opts: { headers?: Record<string, string>; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<Buffer> {
  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { headers: opts.headers, signal: ac.signal, redirect: 'follow' });
    if (!res.ok) throw new ScraperError(`download ${url} failed: HTTP ${res.status}`, 'DOWNLOAD_FAILED');
    const len = Number(res.headers.get('content-length') ?? '0');
    if (len > maxBytes) {
      ac.abort();
      throw new DownloadTooLargeError(maxBytes);
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        ac.abort();
        throw new DownloadTooLargeError(maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
