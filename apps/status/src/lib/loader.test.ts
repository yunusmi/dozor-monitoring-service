import { describe, expect, it } from 'vitest';
import { showLoader } from './loader';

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
