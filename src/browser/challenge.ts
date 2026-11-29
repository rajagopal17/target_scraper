/** Bot-challenge / CAPTCHA markers. We detect and stop; we never attempt a bypass. */

/** Interstitial markers: their presence alone means the page is a challenge wall. */
const WALL_MARKERS: RegExp[] = [
  /id=["']challenge-form["']/i,
  /verify (that )?you are (a )?human/i,
  /cf-chl-|cf_chl_opt|challenge-platform/i,
];

/**
 * CAPTCHA widget markers. Many content pages embed a widget that only guards one action (e.g. UNGM's
 * invisible reCAPTCHA on "Download all documents") while the content itself is public. So a widget counts as
 * a challenge only when the page has little else on it: a CAPTCHA wall, not a CAPTCHA-guarded button.
 * We still never solve or submit the widget.
 */
const WIDGET_MARKERS: RegExp[] = [
  /<iframe[^>]+src=["'][^"']*(captcha|recaptcha|hcaptcha|turnstile)/i,
  /class=["'][^"']*g-recaptcha/i,
  /<div[^>]+class=["'][^"']*h-captcha/i,
];

/** Below this much visible text, a page carrying a CAPTCHA widget is treated as a wall. */
export const WALL_MAX_TEXT_CHARS = 600;

const TITLE_MARKERS = [/just a moment\.\.\./i, /attention required!? \| cloudflare/i, /^security check$/i, /access denied/i];

function visibleTextLength(html: string): number {
  return html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

export function detectChallenge(html: string, title: string): string | null {
  for (const t of TITLE_MARKERS) if (t.test(title.trim())) return `title:${t.source}`;
  for (const m of WALL_MARKERS) if (m.test(html)) return `html:${m.source}`;
  const widget = WIDGET_MARKERS.find((m) => m.test(html));
  if (widget && visibleTextLength(html) < WALL_MAX_TEXT_CHARS) return `html:${widget.source}`;
  return null;
}
