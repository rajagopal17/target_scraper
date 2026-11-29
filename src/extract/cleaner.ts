import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { sha256 } from './dedup.js';
import { collapse, parseHtml } from './dom.js';
import { absolutize, stripTracking } from './url.js';

export interface CleanPage {
  markdown: string;
  links: { text: string; href: string }[];
  contentHash: string;
}

export interface CleanOptions {
  baseUrl: string;
  mode: 'listing' | 'detail';
  maxChars?: number;
}

const LISTING_REMOVE = 'nav, header, footer, script, style, noscript, svg, form[role=search], iframe, template';
const BANNER = /(cookie|consent|gdpr|onetrust)/i;

function turndown(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  td.use(gfm);
  td.remove(['script', 'style', 'noscript']);
  return td;
}

function removeBanners(root: Element): void {
  for (const el of [...root.querySelectorAll('[id],[class]')]) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body' || tag === 'main') continue;
    const sig = `${el.id} ${typeof el.className === 'string' ? el.className : ''}`;
    if (BANNER.test(sig)) el.remove();
  }
}

function absolutizeLinks(root: Element, baseUrl: string): { text: string; href: string }[] {
  const links: { text: string; href: string }[] = [];
  const seen = new Set<string>();
  for (const a of [...root.querySelectorAll('a[href]')]) {
    const abs = absolutize(a.getAttribute('href'), baseUrl);
    if (!abs) { a.removeAttribute('href'); continue; }
    const href = stripTracking(abs);
    a.setAttribute('href', href);
    const text = collapse(a.textContent);
    const key = `${href}|${text}`;
    if (!seen.has(key)) { seen.add(key); links.push({ text, href }); }
  }
  return links;
}

export function normalizeMarkdown(md: string): string {
  return md
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Truncate at a paragraph boundary (falls back to a hard cut when one paragraph is huge). */
export function truncateAtParagraph(md: string, maxChars: number): string {
  if (md.length <= maxChars) return md;
  const paras = md.split('\n\n');
  let out = '';
  for (const p of paras) {
    const next = out ? `${out}\n\n${p}` : p;
    if (next.length > maxChars) break;
    out = next;
  }
  return out || md.slice(0, maxChars);
}

export function cleanHtml(html: string, opts: CleanOptions): CleanPage {
  const maxChars = opts.maxChars ?? (opts.mode === 'detail' ? 12_000 : 20_000);
  const doc = parseHtml(html, opts.baseUrl);
  for (const el of [...doc.querySelectorAll('script, style, noscript, template')]) el.remove();
  let root: Element = doc.body ?? doc.documentElement;

  if (opts.mode === 'detail') {
    removeBanners(root);
    const links = absolutizeLinks(root, opts.baseUrl); // keep links from the whole page (attachments often sit outside main)
    const clone = doc.cloneNode(true) as Document;
    const article = new Readability(clone, { charThreshold: 100 }).parse();
    let md: string;
    if (article?.content) {
      const frag = parseHtml(`<body>${article.content}</body>`, opts.baseUrl);
      absolutizeLinks(frag.body, opts.baseUrl);
      md = turndown().turndown(frag.body.innerHTML);
      if (article.title && !md.includes(article.title)) md = `# ${article.title}\n\n${md}`;
    } else {
      md = turndown().turndown(root.innerHTML);
    }
    const markdown = truncateAtParagraph(normalizeMarkdown(md), maxChars);
    return { markdown, links, contentHash: sha256(markdown) };
  }

  for (const el of [...root.querySelectorAll(LISTING_REMOVE)]) el.remove();
  removeBanners(root);
  const links = absolutizeLinks(root, opts.baseUrl);
  const markdown = truncateAtParagraph(normalizeMarkdown(turndown().turndown(root.innerHTML)), maxChars);
  root = root as Element;
  return { markdown, links, contentHash: sha256(markdown) };
}

/** Markdown for one listing item (an element's outerHTML). */
export function cleanFragment(fragmentHtml: string, baseUrl: string, maxChars = 2500): string {
  // table rows are dropped by the parser outside a table: wrap them, then render cells inline
  const isRow = /^\s*<t[rdh][\s>]/i.test(fragmentHtml);
  const doc = parseHtml(`<body>${isRow ? `<table><tbody>${fragmentHtml}</tbody></table>` : fragmentHtml}</body>`, baseUrl);
  for (const el of [...doc.querySelectorAll('script, style, noscript, svg')]) el.remove();
  absolutizeLinks(doc.body, baseUrl);
  let html = doc.body.innerHTML;
  if (isRow) {
    const td = turndown();
    const cells = [...doc.body.querySelectorAll('td, th')].map((c) => td.turndown(c.innerHTML).trim()).filter(Boolean);
    return truncateAtParagraph(normalizeMarkdown(cells.join(' | ') || collapse(doc.body.textContent)), maxChars);
  }
  return truncateAtParagraph(normalizeMarkdown(turndown().turndown(html)), maxChars);
}

/** Tag/class outline of a page for selector proposal (discovery / self-heal). Collapses repeated siblings. */
export function htmlSkeleton(html: string, maxChars = 15_000, baseUrl = 'https://example.invalid/'): string {
  const doc = parseHtml(html, baseUrl);
  // menus and chrome eat the character budget before the listing; outline the main content only
  for (const el of [...doc.querySelectorAll('script, style, noscript, svg, template, iframe, link, meta, nav, header, footer, [role=navigation], [role=banner], [role=contentinfo]')]) el.remove();
  if (doc.body) removeBanners(doc.body);
  const root = doc.querySelector('main, [role=main]') ?? doc.body;
  const lines: string[] = [];
  let size = 0;
  const label = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 4).join('.')}` : '';
    const href = tag === 'a' && el.getAttribute('href') ? ` href="${el.getAttribute('href')!.slice(0, 80)}"` : '';
    return `${tag}${id}${cls}${href}`;
  };
  const walk = (el: Element, depth: number): void => {
    if (size > maxChars) return;
    const ownText = collapse([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ')).slice(0, 60);
    const line = `${'  '.repeat(depth)}${label(el)}${ownText ? ` "${ownText}"` : ''}`;
    lines.push(line);
    size += line.length + 1;
    const children = [...el.children];
    let i = 0;
    while (i < children.length) {
      const sig = label(children[i]).replace(/ href=.*$/, '');
      let j = i;
      while (j < children.length && label(children[j]).replace(/ href=.*$/, '') === sig) j++;
      const run = j - i;
      const show = Math.min(run, 3);
      for (let k = 0; k < show; k++) walk(children[i + k], depth + 1);
      if (run > show) {
        const more = `${'  '.repeat(depth + 1)}… ${run - show} more ${sig}`;
        lines.push(more);
        size += more.length + 1;
      }
      i = j;
    }
  };
  if (root) walk(root, 0);
  return lines.join('\n').slice(0, maxChars);
}
