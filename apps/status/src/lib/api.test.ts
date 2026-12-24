import { describe, expect, it } from 'vitest';
import { cacheTtlMs, domainPath, MAX_FEED_BYTES, ReadCache, isSlug, readCapped } from './api';
import { apiBaseUrl, ConfigError, DEFAULT_API_URL, publicOrigin } from './config';
import { href, viewStateOf } from './view-state';

describe('settings', () => {
  it('STATUS_API_URL: default, trailing slash, refusals', () => {
    expect(apiBaseUrl({})).toBe(DEFAULT_API_URL);
    expect(apiBaseUrl({ STATUS_API_URL: 'https://app.dozor.run/' })).toBe('https://app.dozor.run');
    expect(apiBaseUrl({ STATUS_API_URL: 'http://api:3000/base/' })).toBe('http://api:3000/base');
    expect(() => apiBaseUrl({ STATUS_API_URL: 'ftp://x' })).toThrow(ConfigError);
    expect(() => apiBaseUrl({ STATUS_API_URL: 'https://user:pw@x' })).toThrow(ConfigError);
    expect(() => apiBaseUrl({ STATUS_API_URL: 'not a url' })).toThrow(ConfigError);
  });

  it('STATUS_PUBLIC_URL: its origin, or null (relative links)', () => {
    expect(publicOrigin({})).toBeNull();
    expect(publicOrigin({ STATUS_PUBLIC_URL: 'https://status.dozor.run/x' })).toBe('https://status.dozor.run');
    expect(publicOrigin({ STATUS_PUBLIC_URL: 'javascript:alert(1)' })).toBeNull();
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
  const failing = (status: number) => () => Promise.resolve({ ok: false as const, status, code: null, field: null });

  function counter() {
    let calls = 0;
    const load = () => {
      calls += 1;
      return Promise.resolve({ ok: true as const, data: calls });
    };
    return { load, calls: () => calls };
  }

  it('keeps answers for the TTL and shares parallel reads of one key', async () => {
    let clock = 0;
    const { load, calls } = counter();
    const cache = new ReadCache(30_000, 2, () => clock);
    const [a, b] = await Promise.all([cache.get('x', load), cache.get('x', load)]);
    expect([a, b, calls()]).toEqual([{ ok: true, data: 1 }, { ok: true, data: 1 }, 1]);
    clock = 29_999;
    expect(await cache.get('x', load)).toEqual({ ok: true, data: 1 });
    clock = 30_000;
    expect(await cache.get('x', load)).toEqual({ ok: true, data: 2 });
  });

  it('caches a 404 (unknown slug) for the TTL: random slugs cost one API read each', async () => {
    let clock = 0;
    let calls = 0;
    const missing = () => {
      calls += 1;
      return Promise.resolve({ ok: false as const, status: 404, code: 'not_found', field: null });
    };
    const cache = new ReadCache(30_000, 10, () => clock);
    await cache.get('nobody', missing);
    clock = 29_000;
    expect(await cache.get('nobody', missing)).toMatchObject({ ok: false, status: 404 });
    expect(calls).toBe(1);
    clock = 30_000;
    await cache.get('nobody', missing);
    expect(calls).toBe(2);
  });

  it('serves the last good answer, marked stale, when a refresh fails (network, 5xx, 429), then waits a TTL before retrying', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock, 600_000);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'good' }));
    for (const status of [429, 0, 503]) {
      clock += 30_000;
      expect(await cache.get('x', failing(status))).toEqual({ ok: true, data: 'good', stale: true });
    }
    let retried = false;
    clock += 10_000;
    expect(
      await cache.get('x', () => {
        retried = true;
        return Promise.resolve({ ok: true as const, data: 'new' });
      }),
    ).toEqual({ ok: true, data: 'good', stale: true });
    expect(retried).toBe(false);
    clock += 20_000;
    expect(await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'new' }))).toEqual({ ok: true, data: 'new' });
  });

  it('a 429 (one visitor out of budget, T-408) is served stale but not counted: the next visitor tries again at once', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock, 600_000);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'good' }));
    clock = 30_000;
    // the rate-limited client's refresh, and a read coalesced with it, get the stale answer
    let release: () => void = () => undefined;
    const limited = new Promise<{ ok: false; status: number; code: null; field: null }>((resolve) => {
      release = () => resolve({ ok: false, status: 429, code: null, field: null });
    });
    const first = cache.get('x', () => limited);
    const waiter = cache.get('x', () => Promise.resolve({ ok: true as const, data: 'not asked' }));
    release();
    expect(await first).toEqual({ ok: true, data: 'good', stale: true });
    expect(await waiter).toEqual({ ok: true, data: 'good', stale: true });
    // the same client again, still limited, a moment later: still stale, and it does not hold the page there
    clock += 1;
    expect(await cache.get('x', failing(429))).toEqual({ ok: true, data: 'good', stale: true });
    // the next visitor (own address, own budget) reads at once, without waiting a TTL
    clock += 1;
    let loads = 0;
    const fresh = () => {
      loads += 1;
      return Promise.resolve({ ok: true as const, data: 'new' });
    };
    expect(await cache.get('x', fresh)).toEqual({ ok: true, data: 'new' });
    expect(loads).toBe(1);
    // a 5xx still backs off for a TTL
    clock += 30_000;
    expect(await cache.get('x', failing(503))).toEqual({ ok: true, data: 'new', stale: true });
    clock += 1;
    expect(await cache.get('x', fresh)).toEqual({ ok: true, data: 'new', stale: true });
    expect(loads).toBe(1);
  });

  it('stops serving stale answers after the bound, and never for a 404 or a 400', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock, 600_000);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'good' }));
    clock = 600_000;
    expect(await cache.get('x', failing(503))).toMatchObject({ ok: false, status: 503 });
    await cache.get('y', () => Promise.resolve({ ok: true as const, data: 'good' }));
    clock += 30_000;
    expect(await cache.get('y', failing(400))).toMatchObject({ ok: false, status: 400 });
    expect(await cache.get('y', failing(404))).toMatchObject({ ok: false, status: 404 });
  });

  it('a flood of 404 keys never evicts a good entry or its stale fallback (404s are bounded apart)', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 3, () => clock, 600_000, 50);
    await cache.get('real', () => Promise.resolve({ ok: true as const, data: 'good' }));
    for (let i = 0; i < 1_000; i++) await cache.get(`made-up-${i}`, failing(404));
    expect(cache.size).toBe(1);
    expect(cache.missingSize).toBe(50);
    // fresh: still served without a load
    expect(await cache.get('real', failing(503))).toEqual({ ok: true, data: 'good' });
    // the API fails after the TTL: the stale fallback is still there
    clock = 60_000;
    for (let i = 1_000; i < 2_000; i++) await cache.get(`made-up-${i}`, failing(404));
    expect(await cache.get('real', failing(429))).toEqual({ ok: true, data: 'good', stale: true });
  });

  it('a page that goes away answers 404 at once and comes back with its next good read', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 1 }));
    clock = 30_000;
    expect(await cache.get('x', failing(404))).toMatchObject({ status: 404 });
    expect(await cache.get('x', failing(503))).toMatchObject({ status: 404 });
    clock = 60_000;
    expect(await cache.get('x', () => Promise.resolve({ ok: true as const, data: 2 }))).toEqual({ ok: true, data: 2 });
    expect(cache.missingSize).toBe(0);
  });

  it('honours the test TTL hook only under vitest and only to shorten', () => {
    expect(cacheTtlMs({ DOZOR_TEST_READ_TTL_MS: '1000' })).toBe(30_000);
    expect(cacheTtlMs({ VITEST: 'true', DOZOR_TEST_READ_TTL_MS: '1000' })).toBe(1_000);
    expect(cacheTtlMs({ VITEST: 'true', DOZOR_TEST_READ_TTL_MS: '999999' })).toBe(30_000);
    expect(cacheTtlMs({ VITEST: 'true', DOZOR_TEST_READ_TTL_MS: '0' })).toBe(30_000);
    expect(cacheTtlMs({ VITEST: 'true' })).toBe(30_000);
  });

  it('does not keep failures and evicts the oldest entry', async () => {
    const { load } = counter();
    const cache = new ReadCache(30_000, 2, () => 0);
    await cache.get('a', failing(503));
    expect(cache.size).toBe(0);
    await cache.get('a', load);
    await cache.get('b', load);
    await cache.get('c', load);
    expect(cache.size).toBe(2);
  });
});

describe('read cache: peek (T-295)', () => {
  const failing = (status: number) => () => Promise.resolve({ ok: false as const, status, code: null, field: null });

  it('nothing known: null, and peeking never loads', () => {
    const cache = new ReadCache(30_000, 10, () => 0);
    expect(cache.peek('x')).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('a good answer while fresh (exactly at the TTL it is gone), the same object get serves', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'good' }));
    expect(cache.peek('x')).toEqual({ ok: true, data: 'good' });
    clock = 29_999;
    expect(cache.peek('x')).toEqual({ ok: true, data: 'good' });
    clock = 30_000;
    expect(cache.peek('x')).toBeNull();
    // a time from the past (a clock that went back) is not believed
    clock = -1;
    expect(cache.peek('x')).toBeNull();
  });

  it('a stale answer stays marked stale; a 404 is the 404', async () => {
    let clock = 0;
    const cache = new ReadCache(30_000, 10, () => clock, 600_000);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'good' }));
    clock = 30_000;
    await cache.get('x', failing(503));
    expect(cache.peek('x')).toEqual({ ok: true, data: 'good', stale: true });
    await cache.get('nobody', failing(404));
    expect(cache.peek('nobody')).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('a failure without a fallback is known for the TTL (get still retries it), and forgotten after any later answer', async () => {
    let clock = 0;
    let loads = 0;
    const cache = new ReadCache(30_000, 10, () => clock);
    const down = () => {
      loads += 1;
      return Promise.resolve({ ok: false as const, status: 503, code: 'unavailable', field: null });
    };
    await cache.get('x', down);
    expect(cache.peek('x')).toEqual({ ok: false, status: 503, code: 'unavailable', field: null });
    await cache.get('x', down);
    expect(loads).toBe(2);
    clock = 30_000;
    expect(cache.peek('x')).toBeNull();
    clock = 31_000;
    await cache.get('x', down);
    await cache.get('x', () => Promise.resolve({ ok: true as const, data: 'back' }));
    expect(cache.peek('x')).toEqual({ ok: true, data: 'back' });
    // a load that throws counts as unreachable
    await cache.get('y', () => Promise.reject(new Error('boom')));
    expect(cache.peek('y')).toMatchObject({ ok: false, status: 0 });
  });

  it('a read in flight is not known yet; clear forgets failures too', async () => {
    const cache = new ReadCache(30_000, 10, () => 0);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const pending = cache.get('x', async () => {
      await gate;
      return { ok: true as const, data: 1 };
    });
    expect(cache.peek('x')).toBeNull();
    open();
    await pending;
    expect(cache.peek('x')).toEqual({ ok: true, data: 1 });
    await cache.get('z', failing(500));
    cache.clear();
    expect(cache.peek('x')).toBeNull();
    expect(cache.peek('z')).toBeNull();
  });
});

describe('paths of the contract', () => {
  it('the domain look-up: one encoded path segment under the prefix', () => {
    expect(domainPath('status.acme.com')).toBe('/public/v1/domains/status.acme.com');
    expect(domainPath('a/../b?x#y')).toBe('/public/v1/domains/a%2F..%2Fb%3Fx%23y');
  });
});

describe('feed size cap', () => {
  const stream = (chunks: number[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size).fill(97));
        controller.close();
      },
    });

  it('reads up to the cap and refuses a larger body while streaming', async () => {
    expect(await readCapped(stream([3, 2]), 5)).toBe('aaaaa');
    expect(await readCapped(stream([3, 3, 1000]), 5)).toBeNull();
    expect(await readCapped(null, 5)).toBe('');
    expect(MAX_FEED_BYTES).toBe(2 * 1024 * 1024);
  });
});
