import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino, { type Logger } from 'pino';

export type { Logger };

const SECRET_KEYS = ['password', 'username', 'cookie', 'cookies', 'storageState', 'apiKey'];

/** pino redact paths: top-level, one level deep (`*.x`) and header forms. */
export const REDACT_PATHS = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => `*.${k}`),
  ...SECRET_KEYS.map((k) => `*.*.${k}`),
  'headers.authorization', 'headers.cookie', 'headers["x-api-key"]', 'headers["set-cookie"]',
  '*.headers.authorization', '*.headers.cookie', '*.headers["x-api-key"]', '*.headers["set-cookie"]',
  '["x-api-key"]', '*["x-api-key"]',
];

/** Writes to logs/scraper-YYYY-MM-DD.log, switching files when the date changes. */
export class DailyFileStream extends Writable {
  private current: WriteStream | null = null;
  private currentDate = '';
  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    const date = new Date().toISOString().slice(0, 10);
    if (date !== this.currentDate) {
      this.current?.end();
      this.current = createWriteStream(path.join(this.dir, `scraper-${date}.log`), { flags: 'a' });
      this.currentDate = date;
    }
    this.current!.write(chunk, cb);
  }
  override _final(cb: (err?: Error | null) => void): void {
    if (this.current) this.current.end(cb);
    else cb();
  }
}

export interface LoggerOptions {
  level?: string;
  logDir?: string | null;        // null → no file output
  stream?: NodeJS.WritableStream; // test injection (replaces stdout)
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.LOG_LEVEL ?? 'info';
  const base = { level, redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } };
  const streams: pino.StreamEntry[] = [{ stream: opts.stream ?? process.stdout }];
  if (opts.logDir) streams.push({ stream: new DailyFileStream(opts.logDir) });
  return pino(base, pino.multistream(streams));
}

/** A logger that discards everything (tests). */
export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}
