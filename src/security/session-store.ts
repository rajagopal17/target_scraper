import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../core/errors.js';
import type { Repository } from '../db/repository.js';

/** Playwright storageState shape (opaque here). */
export type StorageState = { cookies: unknown[]; origins: unknown[] };

export interface SessionStore {
  load(siteId: string): Promise<StorageState | null>;
  save(siteId: string, state: StorageState): Promise<void>;
  clear(siteId: string): Promise<void>;
}

const IV_LEN = 12;
const TAG_LEN = 16;

export function parseKey(b64: string | undefined): Buffer {
  if (!b64) throw new ConfigError('SESSION_KEY is not set (32 bytes, base64)');
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new ConfigError(`SESSION_KEY must decode to 32 bytes (got ${key.length})`);
  return key;
}

/** AES-256-GCM: file = iv(12) | tag(16) | ciphertext. Fresh IV per write. */
export function encrypt(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const iv = blob.subarray(0, IV_LEN);
  const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(IV_LEN + TAG_LEN)), d.final()]);
}

/** Sessions in the `sessions` table: the same encrypted blob the file store wrote, so the key and format are unchanged. */
export class PgSessionStore implements SessionStore {
  constructor(private readonly repo: Repository, private readonly keyB64: string | undefined = process.env.SESSION_KEY) {}

  async load(siteId: string): Promise<StorageState | null> {
    const key = parseKey(this.keyB64);
    const blob = await this.repo.getSessionBlob(siteId);
    if (!blob) return null;
    try {
      return JSON.parse(decrypt(blob, key).toString('utf8')) as StorageState;
    } catch {
      await this.clear(siteId); // tampered / wrong key → drop it; caller re-logs in
      return null;
    }
  }

  async save(siteId: string, state: StorageState): Promise<void> {
    const key = parseKey(this.keyB64);
    await this.repo.putSessionBlob(siteId, encrypt(Buffer.from(JSON.stringify(state), 'utf8'), key));
  }

  async clear(siteId: string): Promise<void> {
    await this.repo.deleteSessionBlob(siteId);
  }
}

/** The pre-Postgres store (data/sessions/<site>.bin). Kept for `migrate-sqlite`, which copies these blobs into Postgres. */
export class FileSessionStore implements SessionStore {
  constructor(private readonly dir: string, private readonly keyB64: string | undefined = process.env.SESSION_KEY) {}

  private file(siteId: string): string {
    return path.join(this.dir, `${siteId}.bin`);
  }

  async load(siteId: string): Promise<StorageState | null> {
    const key = parseKey(this.keyB64);
    let blob: Buffer;
    try {
      blob = await readFile(this.file(siteId));
    } catch {
      return null;
    }
    try {
      return JSON.parse(decrypt(blob, key).toString('utf8')) as StorageState;
    } catch {
      // tampered / wrong key → drop it; caller re-logs in
      await this.clear(siteId);
      return null;
    }
  }

  async save(siteId: string, state: StorageState): Promise<void> {
    const key = parseKey(this.keyB64);
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(siteId), encrypt(Buffer.from(JSON.stringify(state), 'utf8'), key), { mode: 0o600 });
  }

  async clear(siteId: string): Promise<void> {
    await rm(this.file(siteId), { force: true });
  }
}
