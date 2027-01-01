import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { showLoader } from './loader';

const src = (path: string): string => readFileSync(join(import.meta.dirname, '..', path), 'utf8');

describe('wiring of the status page', () => {
  it('the page decides the loader from Sec-Fetch-Site and its data, and varies the cached answer by that header', () => {
    const page = src('pages/[slug]/index.astro');
    expect(page).toMatch(/<Base opening=\{showLoader\(Astro\.request\.headers\.get\('sec-fetch-site'\), page\)\}/);
    const ok = page.slice(page.indexOf("if (state === 'ok' && page !== null) {"), page.indexOf("} else if (state === 'not_found')"));
    expect(ok).toContain("Astro.response.headers.append('Vary', 'Sec-Fetch-Site');");
  });
  it('the layout renders the loader only when asked, with no script', () => {
    const layout = src('layouts/Base.astro');
    expect(layout).toContain("{Astro.props.opening && <Fragment set:html={loaderHtml('status', locale)} />}");
    expect(layout).not.toMatch(/<script/);
  });
});

const ok = { stale: false, partial: false, banners: [{ kind: 'operational' }], components: [{ state: 'operational' }], maintenance: [] };

describe('public status opening', () => {
  it.each(['none', 'same-site', 'cross-site'])('shows a healthy external visit (%s)', (site) => {
    expect(showLoader(site, ok)).toBe(true);
  });
  it.each([null, '', 'unknown', 'same-origin'])('skips missing or internal visits (%s)', (site) => {
    expect(showLoader(site, ok)).toBe(false);
  });
  it('does not delay a failure, maintenance or uncertain health', () => {
    for (const change of [
      { partial: true }, { stale: true }, { maintenance: [{}] }, { components: null }, { components: [] },
      { components: [{ state: 'operational' }, { state: 'degraded' }] },
      ...['incident', 'problem', 'maintenance'].map((kind) => ({ banners: [{ kind }] })),
    ]) expect(showLoader('none', { ...ok, ...change })).toBe(false);
  });
});
