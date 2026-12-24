import { describe, expect, it } from 'vitest';
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH, brandedHtml, brandedTextHtml, brandOrigin, escapeHtml, textToHtml } from './index.ts';

const ORIGIN = 'https://app.dozor.run';

describe('brandOrigin', () => {
  it.each(['https://app.dozor.run', 'https://app.dozor.run:8443', 'http://localhost:5173', 'http://127.0.0.1:3000', 'http://[::1]:8080'])('accepts %s', (value) =>
    expect(brandOrigin(value)).toBe(value),
  );

  it.each([
    ['null', null],
    ['empty', ''],
    ['a path', 'https://app.dozor.run/x'],
    ['a trailing slash', 'https://app.dozor.run/'],
    ['a query', 'https://app.dozor.run?x=1'],
    ['user info', 'https://u:p@app.dozor.run'],
    ['plain http outside loopback', 'http://app.dozor.run'],
    ['relative', '/brand'],
    ['another scheme', 'javascript:alert(1)'],
    ['not a string', 42],
  ])('refuses %s', (_name, value) => expect(brandOrigin(value)).toBeNull());
});

describe('textToHtml', () => {
  it('escapes, keeps paragraphs and line breaks, links http(s) only', () => {
    const html = textToHtml('Привет, <b>"Acme" & Co</b>\nстрока 2\r\n\r\nСсылка: https://app.dozor.run/a?b=1&c=2#token=x.\n\n---\n\njavascript:alert(1) ftp://x');
    expect(html).toBe(
      [
        '<p style="margin:0 0 16px;">Привет, &lt;b&gt;&quot;Acme&quot; &amp; Co&lt;/b&gt;<br>строка 2</p>',
        '<p style="margin:0 0 16px;">Ссылка: <a href="https://app.dozor.run/a?b=1&amp;c=2#token=x" style="color:#796cbf;text-decoration:underline;word-break:break-all;">https://app.dozor.run/a?b=1&amp;c=2#token=x</a>.</p>',
        '<hr style="border:0;border-top:1px solid #e4e4ea;margin:16px 0;">',
        '<p style="margin:0 0 16px;">javascript:alert(1) ftp://x</p>',
      ].join('\n'),
    );
  });

  it('a link cannot break out of its attribute', () => {
    const html = textToHtml('https://x.test/"onmouseover="alert(1) https://x.test/\'><script>');
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/"onmouseover=/);
  });

  it('escapeHtml escapes the five characters', () => expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;'));
});

describe('brandedHtml', () => {
  it('has the header and the footer images by absolute URL, their widths and alt, the escaped title and the body', () => {
    const html = brandedHtml({ origin: ORIGIN, lang: 'en', title: 'A <b>title</b>', bodyHtml: '<p>body</p>' });
    expect(html).not.toBeNull();
    expect(html).toContain(`<img src="${ORIGIN}${BRAND_HEADER_PATH}" width="600" height="100" alt="Dozor"`);
    expect(html).toContain(`<img src="${ORIGIN}${BRAND_FOOTER_PATH}" width="18" height="18" alt=""`);
    expect(html).toContain('<span style="vertical-align:middle;">Dozor</span>');
    expect(html).toContain('<title>A &lt;b&gt;title&lt;/b&gt;</title>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('max-width:600px');
    expect(html).toContain('\n<p>body</p>\n');
    expect(html).not.toMatch(/data:|cid:|src="\//);
  });

  it('has no HTML part without a usable origin, or when it would be larger than the limit', () => {
    expect(brandedHtml({ origin: null, title: 't', bodyHtml: 'b' })).toBeNull();
    expect(brandedHtml({ origin: 'http://app.dozor.run', title: 't', bodyHtml: 'b' })).toBeNull();
    expect(brandedHtml({ origin: ORIGIN, title: 't', bodyHtml: 'x'.repeat(5000), maxBytes: 5000 })).toBeNull();
    expect(brandedTextHtml({ origin: undefined, title: 't', text: 'b' })).toBeUndefined();
  });

  it('has no lang without a language, and wraps a text', () => {
    const html = brandedTextHtml({ origin: ORIGIN, title: 't', text: 'один\n\nдва' });
    expect(html).toContain('<html>\n');
    expect(brandedTextHtml({ origin: ORIGIN, lang: 'ru', title: 't', text: 'x' })).toContain('<html lang="ru">');
    expect(html).toContain('<p style="margin:0 0 16px;">один</p>\n<p style="margin:0 0 16px;">два</p>');
  });
});
