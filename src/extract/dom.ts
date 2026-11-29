import { JSDOM, VirtualConsole } from 'jsdom';

const quiet = new VirtualConsole();

/** Parse HTML without running scripts or loading resources. */
export function parseHtml(html: string, url = 'https://example.invalid/'): Document {
  return new JSDOM(html, { url, virtualConsole: quiet, contentType: 'text/html' }).window.document;
}

export function parseXml(xml: string): Document {
  return new JSDOM(xml, { virtualConsole: quiet, contentType: 'text/xml' }).window.document;
}

export const collapse = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** querySelectorAll that returns [] for invalid selectors instead of throwing. */
export function safeQueryAll(root: ParentNode, selector: string): Element[] {
  try {
    return [...root.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

export function safeQuery(root: ParentNode, selector: string): Element | null {
  try {
    return root.querySelector(selector);
  } catch {
    return null;
  }
}
