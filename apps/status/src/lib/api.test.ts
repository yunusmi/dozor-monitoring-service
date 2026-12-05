import { describe, expect, it } from 'vitest';
import { ReadCache, isSlug } from './api';
import { apiBaseUrl, ConfigError, DEFAULT_API_URL, publicOrigin } from './config';
import { href, viewStateOf } from './view-state';

describe('settings', () => {
  it('STATUS_API_URL: default, trailing slash, refusals', () => {
    expect(apiBaseUrl({})).toBe(DEFAULT_API_URL);
    expect(apiBaseUrl({ STATUS_API_URL: 'https://api.dozor.dev/' })).toBe('https://api.dozor.dev');
    expect(apiBaseUrl({ STATUS_API_URL: 'http://api:3000/base/' })).toBe('http://api:3000/base');
    expect(() => apiBaseUrl({ STATUS_API_URL: 'ftp://x' })).toThrow(ConfigError);
    expect(() => apiBaseUrl({ STATUS_API_URL: 'https://user:pw@x' })).toThrow(ConfigError);
    expect(() => apiBaseUrl({ STATUS_API_URL: 'not a url' })).toThrow(ConfigError);
  });

  it('STATUS_PUBLIC_URL: origin or the request origin', () => {
    expect(publicOrigin('http://localhost:4321', {})).toBe('http://localhost:4321');
    expect(publicOrigin('http://localhost:4321', { STATUS_PUBLIC_URL: 'https://status.dozor.dev/x' })).toBe('https://status.dozor.dev');
    expect(publicOrigin('http://localhost:4321', { STATUS_PUBLIC_URL: 'javascript:alert(1)' })).toBe('http://localhost:4321');
  });

  it('slugs follow the contract', () => {
    expect(isSlug('acme')).toBe(true);
    expect(isSlug('a')).toBe(false);
    expect(isSlug('../admin')).toBe(false);
    expect(isSlug(undefined)).toBe(false);
  });
});

describe('view state in the URL', () => {
  it('Russian and dark by default, keeps non-default choices in links', () => {
    expect(viewStateOf(new URL('https://s.example/acme'))).toEqual({ locale: 'ru', theme: 'dark' });
    const view = viewStateOf(new URL('https://s.example/acme?lang=en&theme=light'));
    expect(view).toEqual({ locale: 'en', theme: 'light' });
    expect(href('/acme/subscribe', view, { via: 'rss' })).toBe('/acme/subscribe?via=rss&lang=en&theme=light');
    expect(href('/acme', { locale: 'ru', theme: 'dark' })).toBe('/acme');
    expect(() => href('acme', view)).toThrow();
  });
});

describe('read cache', () => {
  it('keeps answers for the TTL, shares parallel reads and forgets failures', async () => {
    let clock = 0;
    let calls = 0;
    const cache = new ReadCache(30_000, 2, () => clock);
    const load = () => {
      calls += 1;
      return Promise.resolve({ ok: true as const, data: calls });
    };
    const [a, b] = await Promise.all([cache.get('x', load), cache.get('x', load)]);
    expect([a, b, calls]).toEqual([{ ok: true, data: 1 }, { ok: true, data: 1 }, 1]);
    clock = 29_999;
    expect(await cache.get('x', load)).toEqual({ ok: true, data: 1 });
    clock = 30_000;
    expect(await cache.get('x', load)).toEqual({ ok: true, data: 2 });

    const fail = () => Promise.resolve({ ok: false as const, status: 503, code: null, field: null });
    await cache.get('y', fail);
    expect(cache.size).toBe(1);
    await cache.get('y', load);
    await cache.get('z', load);
    expect(cache.size).toBe(2);
  });
});
