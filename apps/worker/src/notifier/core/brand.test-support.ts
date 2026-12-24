// T-485: what every branded HTML part of a notifier mail must hold (the layout of @dozor/mailer/layout).
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH } from '@dozor/mailer/layout';
import { expect } from 'vitest';

/** A user value with markup: it must arrive escaped, never as a tag. */
export const HOSTILE = '<img src=x onerror=alert(1)>&"\'';
export const HOSTILE_ESCAPED = '&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;';

/** Asserts the two brand images by absolute URL on `origin` with their widths and alt, and no other image source; returns the HTML. */
export function expectBranded(html: string | undefined, origin: string): string {
  expect(html).toBeTypeOf('string');
  const value = html ?? '';
  expect(value).toContain(`<img src="${origin}${BRAND_HEADER_PATH}" width="600" height="100" alt="Dozor"`);
  expect(value).toContain(`<img src="${origin}${BRAND_FOOTER_PATH}" width="18" height="18" alt=""`);
  expect(value.match(/<img /g)).toHaveLength(2);
  expect(value).not.toMatch(/data:|cid:/);
  return value;
}
