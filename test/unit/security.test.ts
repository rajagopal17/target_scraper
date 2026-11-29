import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CredentialMissingError } from '../../src/core/errors.js';
import { createLogger } from '../../src/log/logger.js';
import { EnvCredentialProvider } from '../../src/security/credentials.js';
import { decrypt, encrypt, FileSessionStore } from '../../src/security/session-store.js';

describe('logger redaction (F2)', () => {
  it('never outputs secret values', async () => {
    const out = new PassThrough();
    let text = '';
    out.on('data', (d) => { text += d.toString(); });
    const log = createLogger({ level: 'info', logDir: null, stream: out });
    log.info({
      password: 'hunter2-secret', username: 'alice@example.org',
      cred: { username: 'bob-user', password: 'p@ss-SECRET' },
      headers: { authorization: 'Bearer tok-SECRET', cookie: 'sid=COOKIE-SECRET', 'x-api-key': 'KEY-SECRET' },
      session: { storageState: { cookies: [{ value: 'STATE-SECRET' }] } },
      ['x-api-key']: 'TOP-KEY-SECRET',
      safe: 'visible',
    }, 'creds');
    await new Promise((r) => setTimeout(r, 20));
    for (const s of ['hunter2-secret', 'alice@example.org', 'bob-user', 'p@ss-SECRET', 'tok-SECRET', 'COOKIE-SECRET', 'KEY-SECRET', 'STATE-SECRET', 'TOP-KEY-SECRET']) {
      expect(text).not.toContain(s);
    }
    expect(text).toContain('visible');
    expect(text).toContain('[REDACTED]');
  });
});

describe('credential provider (F3)', () => {
  it('reads CRED_<REF>_USERNAME/PASSWORD and audits the read without values', async () => {
    const events: unknown[] = [];
    const p = new EnvCredentialProvider({ record: (e: unknown) => events.push(e) } as never, { CRED_DEMO_USERNAME: 'u1', CRED_DEMO_PASSWORD: 'pw1' });
    const c = await p.get('DEMO', { siteId: 's', runId: 'r' });
    expect(c).toMatchObject({ username: 'u1', password: 'pw1' });
    expect(JSON.stringify(events)).not.toContain('pw1');
    expect(events[0]).toMatchObject({ event: 'credential_read', siteId: 's', runId: 'r' });
  });

  it('raises CredentialMissingError when env vars are missing', async () => {
    const p = new EnvCredentialProvider(null, {});
    await expect(p.get('NOPE')).rejects.toBeInstanceOf(CredentialMissingError);
  });
});

describe('session store (F3)', () => {
  const key = randomBytes(32).toString('base64');

  it('round-trips encrypt/decrypt with a fresh IV per write', () => {
    const k = Buffer.from(key, 'base64');
    const a = encrypt(Buffer.from('hello'), k);
    const b = encrypt(Buffer.from('hello'), k);
    expect(a.equals(b)).toBe(false);
    expect(decrypt(a, k).toString()).toBe('hello');
  });

  it('saves and loads storageState; file is not plaintext', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sess-'));
    const store = new FileSessionStore(dir, key);
    const state = { cookies: [{ name: 'sid', value: 'abc123' }], origins: [] };
    await store.save('site1', state);
    expect(readFileSync(path.join(dir, 'site1.bin')).toString('latin1')).not.toContain('abc123');
    expect(await store.load('site1')).toEqual(state);
  });

  it('rejects a tampered file and clears it', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sess-'));
    const store = new FileSessionStore(dir, key);
    await store.save('site1', { cookies: [], origins: [] });
    const f = path.join(dir, 'site1.bin');
    const buf = readFileSync(f);
    buf[buf.length - 1] ^= 0xff;
    writeFileSync(f, buf);
    expect(await store.load('site1')).toBeNull();
    expect(existsSync(f)).toBe(false);
  });

  it('requires a 32-byte key', async () => {
    const store = new FileSessionStore(mkdtempSync(path.join(os.tmpdir(), 'sess-')), Buffer.alloc(8).toString('base64'));
    await expect(store.save('x', { cookies: [], origins: [] })).rejects.toThrow(/32 bytes/);
  });
});
