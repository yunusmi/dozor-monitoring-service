// What every HTML part of a notifier mail must hold (T-557: the layout of mails/, renderMail of @dozor/mailer/layout).
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH } from '@dozor/mailer/layout';
import { expect } from 'vitest';

/** A user value with markup: it must arrive escaped, never as a tag. */
export const HOSTILE = '<img src=x onerror=alert(1)>&"\'';
export const HOSTILE_ESCAPED = '&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;';

/**
 * T-557: the layout of mails/: no header image, the 22 px mark by absolute URL on `origin` and the word Dozor, no other image source,
 * a card of at most 600 px; returns the HTML.
 */
export function expectMailLayout(html: string | undefined, origin: string): string {
  expect(html).toBeTypeOf('string');
  const value = html ?? '';
  expect(value).not.toContain(BRAND_HEADER_PATH);
  expect(value).toContain(`<img src="${origin}${BRAND_FOOTER_PATH}" width="22" height="22" alt=""`);
  expect(value).toContain('&nbsp;Dozor</span>');
  expect(value.match(/<img /g)).toHaveLength(1);
  expect(value).toContain('max-width:600px');
  expect(value).not.toMatch(/data:|cid:/);
  return value;
}
