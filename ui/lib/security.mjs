// Request guards for the UI server. Each user runs the UI on their own machine, so the threat is not the network
// but other web pages open in the same browser:
//   - DNS rebinding: a page re-points its own hostname at 127.0.0.1 and becomes "same origin" with this server.
//     Stopped by checking the Host header against an allow-list.
//   - Cross-site requests (CSRF): a page fires a simple POST (text/plain or a form) at 127.0.0.1:8095.
//     Stopped by requiring a JSON body and a same-origin Origin / Sec-Fetch-Site on every state-changing request.
//   - Framing / clickjacking and injected content: stopped by the response headers below.
// When the UI listens beyond loopback (UI_HOST), a shared token is mandatory; on loopback it is optional (UI_TOKEN).
import { createHash, timingSafeEqual } from 'node:crypto';

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const TOKEN_COOKIE = 'ui_token';

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/** Host header values (name:port) this server answers to. `extra` is UI_ALLOWED_HOSTS, comma-separated. */
export function allowedHosts(port, extra = '') {
  const set = new Set(LOOPBACK_NAMES.map((h) => `${h}:${port}`));
  for (const h of String(extra).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) set.add(h.includes(':') && !h.endsWith(']') ? h : `${h}:${port}`);
  return set;
}

const fail = (res, status, error) => res.status(status).json({ error });

/** Rejects requests whose Host header is not one of ours (DNS rebinding). */
export function hostGuard(hosts) {
  return (req, res, next) => (hosts.has(String(req.headers.host ?? '').toLowerCase()) ? next() : fail(res, 403, 'forbidden host'));
}

/**
 * State-changing requests must be JSON and come from our own page. A JSON content type cannot be sent cross-site
 * without a CORS preflight, which this server never approves; Origin / Sec-Fetch-Site are checked as a second layer.
 * Requests without either header (curl, scripts) are not browser-driven and pass to the token check.
 */
export function originGuard(hosts) {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (!req.is('application/json')) return fail(res, 415, 'requests must be application/json');
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'cross-site request refused');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let host = null;
      try { const u = new URL(origin); if (u.protocol === 'http:') host = u.host.toLowerCase(); } catch { /* "null" or junk */ }
      if (!host || !hosts.has(host)) return fail(res, 403, 'cross-origin request refused');
    }
    next();
  };
}

const digest = (s) => createHash('sha256').update(String(s)).digest();
const sameToken = (a, b) => typeof a === 'string' && a.length > 0 && timingSafeEqual(digest(a), digest(b));

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/**
 * With a token configured: `/?token=<t>` sets an HttpOnly, SameSite=Strict cookie and redirects to a clean URL;
 * every /api call then needs that cookie or `Authorization: Bearer <t>`. Without a token this is a no-op.
 */
export function tokenGuard(token) {
  return (req, res, next) => {
    if (!token) return next();
    if (req.method === 'GET' && req.path === '/' && typeof req.query.token === 'string') {
      if (!sameToken(req.query.token, token)) return fail(res, 401, 'wrong token');
      res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`);
      return res.redirect(303, '/');
    }
    if (!req.path.startsWith('/api/')) return next(); // the static page holds no data
    const bearer = String(req.headers.authorization ?? '').match(/^Bearer\s+(.+)$/i)?.[1];
    if (sameToken(bearer, token) || sameToken(cookieValue(req.headers.cookie, TOKEN_COOKIE), token)) return next();
    return fail(res, 401, 'sign-in required: open the link with ?token= printed when the UI started');
  };
}

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

/** Security headers on every response; API responses are never cached. */
export function securityHeaders() {
  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

/** Throws when the listen address is reachable from other machines but no token protects it. */
export function assertSafeBinding(host, token) {
  if (!isLoopbackHost(host) && !token) {
    throw new Error(`UI_HOST=${host} exposes the UI beyond this machine; set UI_TOKEN (a long random string) to allow it`);
  }
}
