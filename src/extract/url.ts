const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl|jsessionid|phpsessid|sid|sessionid|aspsessionid.*)$/i;

/** Resolve `href` against `base`; returns null for non-http(s) or unparsable links. */
export function absolutize(href: string | null | undefined, base: string): string | null {
  if (!href) return null;
  const h = href.trim();
  if (!h || /^(javascript:|mailto:|tel:|data:)/i.test(h)) return null;
  try {
    const u = new URL(h, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Remove tracking/session params (incl. `;jsessionid=` path params). */
export function stripTracking(url: string, opts: { keepFragment?: boolean } = { keepFragment: true }): string {
  let u: URL;
  try { u = new URL(url); } catch { return url; }
  u.pathname = u.pathname.replace(/;(jsessionid|phpsessid|sid)=[^/;?]*/gi, '');
  for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(k)) u.searchParams.delete(k);
  if (!opts.keepFragment) u.hash = '';
  return u.toString();
}

/** Canonical URL for storage: absolute, https preferred, tracking stripped, fragment removed (unless SPA). */
export function canonicalUrl(url: string, opts: { fragmentRouted?: boolean } = {}): string {
  let s = stripTracking(url, { keepFragment: !!opts.fragmentRouted });
  try {
    const u = new URL(s);
    if (!opts.fragmentRouted) u.hash = '';
    s = u.toString();
  } catch { /* keep */ }
  return s;
}

/** normUrl (SPEC 11.6): lowercase host, strip tracking params, sort query params, drop trailing slash. */
export function normUrl(url: string): string {
  let u: URL;
  try { u = new URL(stripTracking(url)); } catch { return url.trim().toLowerCase(); }
  u.hostname = u.hostname.toLowerCase();
  const params = [...u.searchParams.entries()].sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  u.search = '';
  for (const [k, v] of params) u.searchParams.append(k, v);
  u.hash = '';
  let out = u.toString();
  if (out.endsWith('/') && u.search === '') out = out.slice(0, -1);
  return out;
}

export function isHttpUrl(s: string | null | undefined): boolean {
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}
