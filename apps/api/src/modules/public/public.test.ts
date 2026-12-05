import { randomBytes } from 'node:crypto';
import { PublicComponent, PublicIncident, PublicStatus } from '@dozor/contracts/public';
import { describe, expect, it } from 'vitest';
import { publicSet } from './descriptors.ts';
import { EventEmitter } from 'node:events';
import { InFlightLimiter, RateLimiter } from '../../app/rate-limit.ts';
import { createLogger } from '../../app/logger.ts';
import { edgeMiddleware, publicRest } from './edge.ts';
import { buildComponents, buildIncidents, buildPreview, buildStatus, componentState, dayState, FEED_PARAMS, type FeedPage, type FeedRows, publicId, uptimeOf, worst } from './feed.ts';
import { readLink, readLinkKeys, signLink } from './links.ts';
import { renderSubscriptionMail } from './mail.ts';
import { type PageReader, SnapshotCache } from './pages.ts';
import { escapeXml, renderBadge, renderRss } from './render.ts';
import { fit } from './rows.ts';

const PAGE = '018f0000-0000-7000-8000-000000000001';
const SUB = '018f0000-0000-7000-8000-000000000002';
const S1 = '018f0000-0000-7000-8000-0000000000a1';
const S2 = '018f0000-0000-7000-8000-0000000000a2';
const INC = '018f0000-0000-7000-8000-0000000000c1';
const NOW = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const DAY = 86_400_000;
const TODAY = Date.UTC(2026, 11, 5);

const page: FeedPage = {
  id: PAGE,
  name: 'Acme',
  components: [
    { id: '018f0000-0000-7000-8000-0000000000b1', name: 'API', serviceIds: [S1] },
    { id: '018f0000-0000-7000-8000-0000000000b2', name: 'Payments', serviceIds: [S2] },
  ],
};

const empty: FeedRows = { openIncidents: [], maintenance: [], updates: [], incidents: new Map(), days: new Map() };

describe('feed', () => {
  it('uptime: valid results only; none judged is null, never 100', () => {
    expect(uptimeOf(1000, 1)).toBe(99.9);
    expect(uptimeOf(0, 0)).toBeNull();
    expect(uptimeOf(Number.NaN, 0)).toBeNull();
    expect(uptimeOf(10, 20)).toBe(0);
  });

  it('day state: thresholds are exclusive below, a day without data is unknown', () => {
    expect(dayState(null, FEED_PARAMS)).toBe('unknown');
    expect(dayState(99.9, FEED_PARAMS)).toBe('operational');
    expect(dayState(99.89, FEED_PARAMS)).toBe('degraded');
    expect(dayState(99, FEED_PARAMS)).toBe('degraded');
    expect(dayState(98.99, FEED_PARAMS)).toBe('partial_outage');
    expect(dayState(94.99, FEED_PARAMS)).toBe('major_outage');
  });

  it('component state: worst open incident, maintenance only without an outage, incidents of other services ignored', () => {
    const rows: FeedRows = {
      ...empty,
      openIncidents: [
        { rootServiceId: S1, severity: 'warning', maintenance: false },
        { rootServiceId: S1, severity: 'critical', maintenance: false },
        { rootServiceId: S2, severity: 'critical', maintenance: true },
      ],
      maintenance: [{ id: 'm', title: 't', message: 'm', startsAt: new Date(NOW.getTime() - 1000), endsAt: new Date(NOW.getTime() + 1000), serviceIds: [S2] }],
    };
    expect(componentState([S1], rows, NOW, FEED_PARAMS)).toBe('major_outage');
    expect(componentState([S2], rows, NOW, FEED_PARAMS)).toBe('maintenance');
    // ends exactly now: over
    expect(componentState([S2], rows, new Date(NOW.getTime() + 1000), FEED_PARAMS)).toBe('operational');
    expect(worst(['operational', 'maintenance', 'degraded'])).toBe('degraded');
  });

  it('components: 90 days oldest first, UTC dates, uptime over the window; the answer passes the contract', () => {
    const rows: FeedRows = {
      ...empty,
      days: new Map([[S1, [{ day: TODAY, valid: 100, failed: 10, latencySum: 500, latencyCount: 5 }, { day: TODAY - 89 * DAY, valid: 100, failed: 0, latencySum: 0, latencyCount: 0 }, { day: TODAY - 90 * DAY, valid: 100, failed: 100, latencySum: 0, latencyCount: 0 }]]]),
    };
    const components = buildComponents(page, rows, NOW, FEED_PARAMS);
    expect(PublicComponent.array().safeParse(components).success).toBe(true);
    const api = components[0];
    expect(api?.days).toHaveLength(90);
    expect(api?.days[0]).toEqual({ date: '2026-09-07', uptime: 100, state: 'operational' });
    expect(api?.days[89]).toEqual({ date: '2026-12-05', uptime: 90, state: 'major_outage' });
    // the day before the window is not counted
    expect(api?.uptime_90d).toBe(95);
    expect(components[1]?.uptime_90d).toBeNull();
  });

  it('incidents: grouped by incident, opaque ids, titles from component names, newest update first; nothing internal leaves', () => {
    const rows: FeedRows = {
      ...empty,
      updates: [
        { id: '018f0000-0000-7000-8000-0000000000d1', incidentId: INC, state: 'investigating', message: 'Looking', at: new Date(NOW.getTime() - 3000) },
        { id: '018f0000-0000-7000-8000-0000000000d2', incidentId: null, state: 'monitoring', message: 'Notice', at: new Date(NOW.getTime() - 2000) },
        { id: '018f0000-0000-7000-8000-0000000000d3', incidentId: INC, state: 'resolved', message: 'Fixed', at: new Date(NOW.getTime() - 1000) },
      ],
      incidents: new Map([[INC, { title: 'GET https://internal.acme/health 502', startedAt: new Date(NOW.getTime() - 9000), rootServiceId: S1 }]]),
    };
    const incidents = buildIncidents(page, rows, FEED_PARAMS);
    expect(PublicIncident.array().safeParse(incidents).success).toBe(true);
    expect(incidents.map((i) => i.title)).toEqual(['API', 'Acme']);
    expect(incidents[0]).toMatchObject({ state: 'resolved', resolved_at: new Date(NOW.getTime() - 1000).toISOString(), started_at: new Date(NOW.getTime() - 9000).toISOString() });
    expect(incidents[0]?.updates.map((u) => u.message)).toEqual(['Fixed', 'Looking']);
    const text = JSON.stringify(incidents);
    expect(text).not.toContain(INC);
    expect(text).not.toContain('internal.acme');
    expect(text).not.toContain('0000000000d1');
    const status = buildStatus(page, rows, NOW, FEED_PARAMS);
    expect(PublicStatus.safeParse(status).success).toBe(true);
    expect(status.incidents.map((i) => i.title)).toEqual(['Acme']);
    // the internal title only when the parameter says so
    expect(buildIncidents(page, rows, { ...FEED_PARAMS, incidentTitle: 'incident' })[0]?.title).toBe('GET https://internal.acme/health 502');
  });

  it('publicId: stable per page, different per page and kind, a valid UUID', () => {
    const a = publicId(PAGE, 'incident', INC);
    expect(a).toBe(publicId(PAGE, 'incident', INC));
    expect(a).not.toBe(publicId(SUB, 'incident', INC));
    expect(a).not.toBe(publicId(PAGE, 'maintenance', INC));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('preview: unknown days stay unknown, response time only when the page shows it', () => {
    const rows: FeedRows = { ...empty, days: new Map([[S1, [{ day: TODAY, valid: 10, failed: 0, latencySum: 1000, latencyCount: 4 }]]]) };
    const shown = buildPreview(page, rows, NOW, FEED_PARAMS, true);
    const comps = shown['components'] as Record<string, { response_ms: number | null; days: string[] }>;
    expect(comps['018f0000-0000-7000-8000-0000000000b1']?.response_ms).toBe(250);
    expect(comps['018f0000-0000-7000-8000-0000000000b1']?.days[0]).toBe('unknown');
    const hidden = buildPreview(page, rows, NOW, FEED_PARAMS, false)['components'] as Record<string, { response_ms: number | null }>;
    expect(hidden['018f0000-0000-7000-8000-0000000000b1']?.response_ms).toBeNull();
  });
});

describe('links', () => {
  const keys = [randomBytes(32)];
  const claims = { purpose: 'confirm' as const, pageId: PAGE, subscriberId: SUB, issuedAt: 1_765_000_000 };

  it('round trip; another purpose, key, or a changed byte is refused', () => {
    const token = signLink(keys, claims);
    expect(token.length).toBeLessThan(120);
    expect(readLink(keys, token, 'confirm')).toEqual(claims);
    expect(readLink(keys, token, 'unsubscribe')).toBeNull();
    expect(readLink([randomBytes(32)], token, 'confirm')).toBeNull();
    const flipped = `${token.slice(0, 10)}${token[10] === 'A' ? 'B' : 'A'}${token.slice(11)}`;
    expect(readLink(keys, flipped, 'confirm')).toBeNull();
    for (const bad of [undefined, 42, '', 'v1..', `${token}x`, token.replace('v1.', 'v2.')]) expect(readLink(keys, bad, 'confirm')).toBeNull();
  });

  it('rotation: a token of an older key still reads while that key is listed', () => {
    const old = randomBytes(32);
    const token = signLink([old], claims);
    expect(readLink([randomBytes(32), old], token, 'confirm')).toEqual(claims);
  });

  it('keys: unset is null; short or too many keys refused without the value in the message', () => {
    expect(readLinkKeys(undefined)).toBeNull();
    expect(readLinkKeys(' ')).toBeNull();
    const short = randomBytes(16).toString('base64');
    expect(() => readLinkKeys(short)).toThrow(/STATUS_LINK_KEYS/);
    try {
      readLinkKeys(short);
    } catch (error) {
      expect(String(error)).not.toContain(short);
    }
    expect(() => readLinkKeys(Array.from({ length: 5 }, () => randomBytes(32).toString('base64')).join(','))).toThrow();
    expect(readLinkKeys(`${randomBytes(32).toString('base64')},${randomBytes(40).toString('base64')}`)).toHaveLength(2);
  });
});

describe('render', () => {
  it('escapes customer text in the badge and the feed', () => {
    expect(escapeXml('<a href="x">&\u0001')).toBe('&#60;a href=&#34;x&#34;&#62;&#38;');
    const badge = renderBadge('<script>', 'major_outage');
    expect(badge).not.toContain('<script>');
    expect(badge).toContain('major outage');
    const rss = renderRss({ title: 'A&B', link: 'https://status.example/acme', incidents: [{ id: PAGE, title: 'API', state: 'resolved', started_at: NOW.toISOString(), resolved_at: null, updates: [{ state: 'resolved', message: '<b>ok</b>', at: NOW.toISOString() }] }] }, NOW);
    expect(rss).toContain('<title>A&#38;B</title>');
    expect(rss).toContain('&#60;b&#62;ok&#60;/b&#62;');
    expect(rss).toContain('<rss version="2.0">');
  });

  it('subscription mail: one-line page name, both links, Russian first', () => {
    const mail = renderSubscriptionMail({ to: 'a@example.com', pageName: 'Acme\r\nBcc: x@y', confirmUrl: 'https://s/c', unsubscribeUrl: 'https://s/u' });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text.indexOf('подтвердите подписку')).toBeGreaterThanOrEqual(0);
    expect(mail.text.indexOf('подтвердите подписку')).toBeLessThan(mail.text.indexOf('To receive'));
    expect(mail.text.indexOf('https://s/c')).toBeLessThan(mail.text.indexOf('To receive'));
    expect(mail.text).toContain('https://s/u');
  });
});

describe('edge and descriptors', () => {
  it('both prefixes of Q-68, distinct ids, same handlers', () => {
    const a = publicSet('/public/v1');
    const b = publicSet('/api/public/v1');
    expect(a.status.path).toBe('/public/v1/{page}/status');
    expect(b.status.path).toBe('/api/public/v1/{page}/status');
    expect(b.status.id).toBe('public.status.api');
    expect(b.confirm.path).toBe('/api/public/v1/{page}/subscriptions/confirm');
  });

  it('publicRest: only paths under a prefix, query ignored, bounded', () => {
    const prefixes = ['/public/v1', '/api/public/v1'] as const;
    expect(publicRest('/public/v1/acme/status?x=1', prefixes)).toBe('/acme/status');
    expect(publicRest('/api/public/v1/acme/feed.rss', prefixes)).toBe('/acme/feed.rss');
    expect(publicRest('/api/v1/status-pages', prefixes)).toBeNull();
    expect(publicRest('/public/v10/acme', prefixes)).toBeNull();
    expect(publicRest(`/public/v1/${'a'.repeat(3000)}`, prefixes)).toBeNull();
    expect(publicRest(undefined, prefixes)).toBeNull();
  });
});

describe('snapshot cache', () => {
  function reader(): PageReader & { reads: number } {
    const state = {
      reads: 0,
      lookup: async <T,>(_slug: string, fn: (scope: never) => Promise<T>): Promise<T> => {
        state.reads += 1;
        return fn({ query: () => Promise.resolve([{ org_id: SUB, id: PAGE }]) } as never);
      },
      tenant: async <T,>(_org: string, fn: (scope: never) => Promise<T>): Promise<T> => fn({ orgId: SUB, query: (sql: string) => Promise.resolve(sql.includes('FROM status_pages') ? [{ id: PAGE, name: 'Acme', slug: 'acme', options: {} }] : []) } as never),
    };
    return state;
  }

  it('one read per 30 s; exactly 30 s later it reads again; a time from the future is not believed', async () => {
    const r = reader();
    const cache = new SnapshotCache(FEED_PARAMS);
    await cache.get(r, 'acme', NOW);
    await cache.get(r, 'acme', new Date(NOW.getTime() + 29_999));
    expect(r.reads).toBe(1);
    await cache.get(r, 'acme', new Date(NOW.getTime() + 30_000));
    expect(r.reads).toBe(2);
    await cache.get(r, 'acme', new Date(NOW.getTime() - 60_000));
    expect(r.reads).toBe(3);
  });

  it('bounded: the oldest page goes first', async () => {
    const r = reader();
    const cache = new SnapshotCache(FEED_PARAMS, 30_000, 2);
    for (const slug of ['aaa', 'bbb', 'ccc']) await cache.get(r, slug, NOW);
    expect(cache.size).toBe(2);
    await cache.get(r, 'aaa', NOW);
    expect(r.reads).toBe(4);
  });
});

const EMOJI = '\u{1F525}'; // two UTF-16 units

describe('review round 1: texts cut by characters, never half a surrogate pair', () => {
  it('fit: an emoji across the boundary is left out whole', () => {
    expect(fit(`${'a'.repeat(39)}${EMOJI}`, 40)).toBe('a'.repeat(39));
    expect(fit(`${'a'.repeat(38)}${EMOJI}`, 40)).toBe(`${'a'.repeat(38)}${EMOJI}`);
    expect(fit('short', 40)).toBe('short');
    expect(fit(EMOJI.repeat(3), 1)).toBe('');
  });

  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('badge label at 40, incident title at 300, maintenance title at 200 and message at 4000, update message at 4000', () => {
    expect(renderBadge(`${'a'.repeat(39)}${EMOJI}tail`, 'operational')).not.toMatch(lone);
    const longName = `${'n'.repeat(299)}${EMOJI}`;
    const named: FeedPage = { ...page, components: [{ id: '018f0000-0000-7000-8000-0000000000b1', name: longName, serviceIds: [S1] }] };
    const rows: FeedRows = {
      ...empty,
      updates: [{ id: '018f0000-0000-7000-8000-0000000000d1', incidentId: INC, state: 'investigating', message: `${'m'.repeat(3999)}${EMOJI}`, at: NOW }],
      incidents: new Map([[INC, { title: 'x', startedAt: NOW, rootServiceId: S1 }]]),
      maintenance: [{ id: 'm', title: `${'t'.repeat(199)}${EMOJI}`, message: `${'w'.repeat(3999)}${EMOJI}`, startsAt: NOW, endsAt: new Date(NOW.getTime() + 1000), serviceIds: [S1] }],
    };
    const status = buildStatus(named, rows, NOW, FEED_PARAMS);
    expect(PublicStatus.safeParse(status).success).toBe(true);
    expect(status.maintenance[0]?.title).toHaveLength(199);
    expect(status.maintenance[0]?.message).toHaveLength(3999);
    const incidents = buildIncidents(named, rows, FEED_PARAMS);
    expect(PublicIncident.array().safeParse(incidents).success).toBe(true);
    expect(incidents[0]?.title).toHaveLength(299);
    expect(incidents[0]?.updates[0]?.message).toHaveLength(3999);
    expect(JSON.stringify([status, incidents])).not.toMatch(lone);
    const components = buildComponents({ ...page, components: [{ id: '018f0000-0000-7000-8000-0000000000b1', name: `${'c'.repeat(119)}${EMOJI}`, serviceIds: [S1] }] }, rows, NOW, FEED_PARAMS);
    expect(PublicComponent.array().safeParse(components).success).toBe(true);
  });
});

describe('review round 1: the cache merges parallel misses', () => {
  function slowReader(): PageReader & { reads: number; fail: boolean; release: () => void } {
    let open: () => void = () => undefined;
    let gate = new Promise<void>((resolve) => (open = resolve));
    const state = {
      reads: 0,
      fail: false,
      release: () => {
        open();
        gate = new Promise<void>((resolve) => (open = resolve));
      },
      lookup: async <T,>(_slug: string, fn: (scope: never) => Promise<T>): Promise<T> => {
        state.reads += 1;
        await gate;
        if (state.fail) throw new Error('database down');
        return fn({ query: () => Promise.resolve([{ org_id: SUB, id: PAGE }]) } as never);
      },
      tenant: async <T,>(_org: string, fn: (scope: never) => Promise<T>): Promise<T> => fn({ orgId: SUB, query: (sql: string) => Promise.resolve(sql.includes('FROM status_pages') ? [{ id: PAGE, name: 'Acme', slug: 'acme', options: {} }] : []) } as never),
    };
    return state;
  }

  it('N parallel gets of a cold slug read once', async () => {
    const r = slowReader();
    const cache = new SnapshotCache(FEED_PARAMS);
    const all = Promise.all(Array.from({ length: 50 }, () => cache.get(r, 'acme', NOW)));
    expect(cache.reading).toBe(1);
    r.release();
    const snaps = await all;
    expect(r.reads).toBe(1);
    expect(new Set(snaps).size).toBe(1);
    expect(cache.reading).toBe(0);
  });

  it('a rejected read is not cached: the next get reads again', async () => {
    const r = slowReader();
    r.fail = true;
    const cache = new SnapshotCache(FEED_PARAMS);
    const first = Promise.all([cache.get(r, 'acme', NOW), cache.get(r, 'acme', NOW)]);
    r.release();
    await expect(first).rejects.toThrow('database down');
    expect(r.reads).toBe(1);
    expect(cache.reading).toBe(0);
    expect(cache.size).toBe(0);
    r.fail = false;
    const again = cache.get(r, 'acme', NOW);
    r.release();
    await again;
    expect(r.reads).toBe(2);
  });
});

describe('review round 1: edge limits', () => {
  interface FakeResponse {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
    ended: Promise<void>;
    setHeader(name: string, value: string): void;
    end(chunk?: string): void;
    getHeader(name: string): string | undefined;
  }
  function response(): FakeResponse {
    let done: () => void = () => undefined;
    const r: FakeResponse = {
      statusCode: 200,
      headers: {},
      body: '',
      ended: new Promise<void>((resolve) => (done = resolve)),
      setHeader(name, value) {
        r.headers[name.toLowerCase()] = String(value);
      },
      getHeader(name) {
        return r.headers[name.toLowerCase()];
      },
      end(chunk) {
        r.body = chunk ?? '';
        done();
      },
    };
    return r;
  }
  const request = (method: string, url: string) => Object.assign(new EventEmitter(), { method, url, headers: {}, socket: { remoteAddress: '203.0.113.7' } });

  function edge(database: unknown, address = new RateLimiter({ limit: 2, windowMs: 60_000 }), inFlight = new InFlightLimiter(2)) {
    return edgeMiddleware({
      prefixes: ['/public/v1'],
      addressLimiter: address,
      inFlight,
      snapshots: new SnapshotCache(FEED_PARAMS),
      params: FEED_PARAMS,
      database: database as never,
      now: () => NOW,
      logger: createLogger(() => undefined),
      publicUrl: null,
    });
  }

  it('POSTs above the address window are refused with 429 before the handler; GETs are not counted', () => {
    const mw = edge({});
    let passed = 0;
    for (let i = 0; i < 4; i += 1) mw(request('GET', '/public/v1/acme/status') as never, response() as never, () => (passed += 1));
    for (let i = 0; i < 3; i += 1) {
      const res = response();
      mw(request('POST', '/public/v1/acme/subscribe') as never, res as never, () => (passed += 1));
      if (i === 2) {
        expect(res.statusCode).toBe(429);
        expect(res.headers['retry-after']).toBeDefined();
      }
    }
    expect(passed).toBe(6);
  });

  it('RSS reads above the in-flight cap of one address are refused; the slots come back when the reads end', async () => {
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let lookups = 0;
    const database = {
      lookup: async () => {
        lookups += 1;
        await held;
        throw new Error('stop');
      },
    };
    const mw = edge(database);
    const answers = ['aaa', 'bbb', 'ccc'].map((slug) => {
      const res = response();
      mw(request('GET', `/public/v1/${slug}/feed.rss`) as never, res as never, () => undefined);
      return res;
    });
    expect(answers[2]?.statusCode).toBe(429);
    expect(lookups).toBe(2);
    finish();
    await Promise.all(answers.slice(0, 2).map((r) => r.ended));
    const after = response();
    mw(request('GET', '/public/v1/ddd/feed.rss') as never, after as never, () => undefined);
    expect(after.statusCode).not.toBe(429);
  });

  it('a preflight is answered with 204 and the CORS headers; other paths pass untouched', () => {
    const mw = edge({});
    const res = response();
    mw(request('OPTIONS', '/public/v1/acme/subscribe') as never, res as never, () => undefined);
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const other = response();
    let passed = false;
    mw(request('GET', '/api/v1/status-pages') as never, other as never, () => (passed = true));
    expect(passed).toBe(true);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('review round 2', () => {
  it('a read that started before an eviction does not put its rows back; its waiters still get them', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let reads = 0;
    const reader: PageReader = {
      lookup: async <T,>(_slug: string, fn: (scope: never) => Promise<T>): Promise<T> => {
        reads += 1;
        await gate;
        return fn({ query: () => Promise.resolve([{ org_id: SUB, id: PAGE }]) } as never);
      },
      tenant: async <T,>(_org: string, fn: (scope: never) => Promise<T>): Promise<T> => fn({ orgId: SUB, query: (sql: string) => Promise.resolve(sql.includes('FROM status_pages') ? [{ id: PAGE, name: 'Acme', slug: 'acme', options: {} }] : []) } as never),
    };
    const cache = new SnapshotCache(FEED_PARAMS);
    const slow = cache.get(reader, 'acme', NOW);
    cache.evict('acme');
    open();
    expect((await slow).page.name).toBe('Acme');
    expect(cache.size).toBe(0);
    await cache.get(reader, 'acme', NOW);
    expect(reads).toBe(2);
    expect(cache.size).toBe(1);
  });

  it('RSS: a failure while answering is a 500, logged, and no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const logged: string[] = [];
    try {
      let status = 0;
      let done: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => (done = resolve));
      const headers: Record<string, string> = {};
      const res = {
        get statusCode() {
          return status;
        },
        set statusCode(value: number) {
          status = value;
        },
        headersSent: false,
        setHeader(name: string, value: string) {
          // the content type of the feed cannot be set: a failure inside the success path
          if (name === 'content-type' && value.startsWith('application/rss+xml')) throw new Error('socket gone');
          headers[name] = value;
        },
        getHeader: (name: string) => headers[name],
        end: () => done(),
      };
      const snapshots = new SnapshotCache(FEED_PARAMS);
      const mw = edgeMiddleware({
        prefixes: ['/public/v1'],
        addressLimiter: new RateLimiter({ limit: 10, windowMs: 60_000 }),
        inFlight: new InFlightLimiter(2),
        snapshots,
        params: FEED_PARAMS,
        database: {
          lookup: <T,>(_k: string, _s: string, fn: (scope: never) => Promise<T>) => fn({ query: () => Promise.resolve([{ org_id: SUB, id: PAGE }]) } as never),
          tenant: <T,>(_o: string, fn: (scope: never) => Promise<T>) => fn({ orgId: SUB, query: (sql: string) => Promise.resolve(sql.includes('FROM status_pages') ? [{ id: PAGE, name: 'Acme', slug: 'acme', options: {} }] : []) } as never),
        } as never,
        now: () => NOW,
        logger: { ...createLogger(() => undefined), error: (event: string) => void logged.push(event) },
        publicUrl: null,
      });
      mw(Object.assign(new EventEmitter(), { method: 'GET', url: '/public/v1/acme/feed.rss?secret=1', headers: {}, socket: { remoteAddress: '203.0.113.9' } }) as never, res as never, () => undefined);
      await ended;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(status).toBe(500);
      expect(logged).toContain('public.rss_failed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
