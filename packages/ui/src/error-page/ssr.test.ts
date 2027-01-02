// @vitest-environment node
// The static pages of the web server (T-540) are rendered from this component on the server: no window, no document.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ERROR_PAGE_KINDS, ERROR_PAGE_TEXTS, ErrorPage, fill } from './index';

describe('ErrorPage on the server', () => {
  it('renders every kind without a DOM', () => {
    expect(typeof document).toBe('undefined');
    for (const kind of ERROR_PAGE_KINDS) {
      const html = renderToStaticMarkup(h(ErrorPage, { kind, title: 't', text: 'x' }));
      expect(html).toContain('class="dze"');
      expect(html).toContain('aria-hidden="true"');
    }
  });

  it('a 503 page in English with the texts of the table', () => {
    const en = ERROR_PAGE_TEXTS.en;
    const html = renderToStaticMarkup(h(ErrorPage, { kind: 'unavailable', lang: 'en', title: en.unavailableTitle, text: fill(en.unavailableText, { t: '0:10' }), footStart: fill(en.errorCode, { code: 503 }) }));
    expect(html).toContain('lang="en"');
    expect(html).toContain('data-tone="bad"');
    expect(html).toContain('This page will check again in 0:10');
    expect(html).toContain('Error 503');
  });
});
