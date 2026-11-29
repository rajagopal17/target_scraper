/** Bot-challenge / CAPTCHA markers. We detect and stop; we never attempt a bypass. */
const HTML_MARKERS: RegExp[] = [
  /<iframe[^>]+src=["'][^"']*(captcha|recaptcha|hcaptcha|turnstile)/i,
  /id=["']challenge-form["']/i,
  /verify (that )?you are (a )?human/i,
  /cf-chl-|cf_chl_opt|challenge-platform/i,
  /class=["'][^"']*g-recaptcha/i,
  /<div[^>]+class=["'][^"']*h-captcha/i,
];
const TITLE_MARKERS = [/just a moment\.\.\./i, /attention required!? \| cloudflare/i, /^security check$/i, /access denied/i];

export function detectChallenge(html: string, title: string): string | null {
  for (const t of TITLE_MARKERS) if (t.test(title.trim())) return `title:${t.source}`;
  for (const m of HTML_MARKERS) if (m.test(html)) return `html:${m.source}`;
  return null;
}
