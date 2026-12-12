/**
 * Guardrails for the REST API when other programs call it:
 *  - scoped API keys (read < run < admin), each with a name that becomes the audit actor;
 *  - fixed-window rate limits per key, a tighter one for starting runs, and a per-IP cap on failed sign-ins;
 *  - an SSRF check for site URLs, so a caller cannot point the headless browser at internal addresses.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ValidationError } from '../core/errors.js';

export type Scope = 'read' | 'run' | 'admin';
const RANK: Record<Scope, number> = { read: 1, run: 2, admin: 3 };
export const allows = (have: Scope, need: Scope) => RANK[have] >= RANK[need];

export interface Principal { name: string; scope: Scope; digest: Buffer }

const digest = (s: string) => createHash('sha256').update(s).digest();

export const MIN_KEY_LENGTH = 32;
const PLACEHOLDER = /change-me|dev-local|example|secret|password|^test/i;

/**
 * Keys come from SCRAPER_API_KEY (one admin key, named "admin") and SCRAPER_API_KEYS:
 * `name:scope:key` entries separated by `;` or newlines, e.g. `reporting:read:...;pipeline:run:...`.
 */
export function parseApiKeys(adminKey: string, extra = ''): Principal[] {
  const out: Principal[] = [];
  if (adminKey) out.push({ name: 'admin', scope: 'admin', digest: digest(adminKey) });
  for (const raw of extra.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = raw.match(/^([a-z0-9][a-z0-9_-]{0,39}):(read|run|admin):(.+)$/i);
    if (!m) throw new Error(`SCRAPER_API_KEYS: entry "${raw.split(':')[0]}" must be name:scope:key with scope read|run|admin`);
    const [, name, scope, key] = m;
    if (out.some((p) => p.name === name.toLowerCase())) throw new Error(`SCRAPER_API_KEYS: duplicate key name "${name}"`);
    out.push({ name: name.toLowerCase(), scope: scope.toLowerCase() as Scope, digest: digest(key) });
  }
  return out;
}

/** Problems that make a key unsafe to run with (checked at server start, not in tests). */
export function weakKeyProblems(adminKey: string, extra = ''): string[] {
  const keys: [string, string][] = adminKey ? [['admin', adminKey]] : [];
  for (const raw of extra.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const parts = raw.split(':');
    keys.push([parts[0], parts.slice(2).join(':')]);
  }
  const problems: string[] = [];
  for (const [name, key] of keys) {
    if (key.length < MIN_KEY_LENGTH) problems.push(`key "${name}" is shorter than ${MIN_KEY_LENGTH} characters`);
    else if (PLACEHOLDER.test(key)) problems.push(`key "${name}" looks like a placeholder`);
  }
  return problems;
}

/** Constant-time match against every configured key (no early exit that would reveal which one was close). */
export function authenticate(principals: Principal[], presented: unknown): Principal | null {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 512) return null;
  const d = digest(presented);
  let hit: Principal | null = null;
  for (const p of principals) if (timingSafeEqual(d, p.digest) && !hit) hit = p;
  return hit;
}

// ---- rate limiting -------------------------------------------------------------------------------

export interface RateLimits { requestsPerMinute: number; runsPerHour: number; authFailuresPerMinute: number }

/** Fixed-window counters, in memory (one process serves the API). */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Counts one hit; returns seconds to wait when over `limit` in the window, else 0. */
  hit(key: string, limit: number, windowMs: number): number {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= windowMs) { w = { start: t, count: 0 }; this.windows.set(key, w); }
    w.count++;
    if (this.windows.size > 10_000) this.sweep(t, windowMs);
    return w.count > limit ? Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) : 0;
  }

  private sweep(t: number, windowMs: number) {
    for (const [k, w] of this.windows) if (t - w.start >= Math.max(windowMs, 3_600_000)) this.windows.delete(k);
  }
}

// ---- SSRF -----------------------------------------------------------------------------------------

export type Resolver = (host: string) => Promise<string[]>;
export const dnsResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

function ipv4Blocked(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** True for loopback, private, link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast and reserved ranges. */
export function isBlockedAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Blocked(ip);
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Blocked(mapped[1]);
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6) || v6.startsWith('64:ff9b:') || v6.startsWith('2001:db8');
}

/** Rejects URLs the headless browser must never be sent to. Resolves DNS so `internal.example -> 10.x` is caught too. */
export async function assertPublicUrl(raw: string, resolve: Resolver = dnsResolver): Promise<void> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ValidationError('entryUrl: not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ValidationError('entryUrl: only http and https are allowed');
  if (u.username || u.password) throw new ValidationError('entryUrl: credentials in the URL are not allowed; use credentialRef');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !isIP(host)) {
    throw new ValidationError('entryUrl: internal host names are not allowed');
  }
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    try { addrs = await resolve(host); } catch { throw new ValidationError(`entryUrl: host ${host} does not resolve`); }
  }
  if (!addrs.length || addrs.some(isBlockedAddress)) throw new ValidationError('entryUrl: points to a private, loopback or reserved address');
}
