import { randomBytes } from 'node:crypto';
import { PublicComponent, PublicId, PublicIncident, PublicStatus, publicFeed, publicSubscriptionConfirm, publicSubscriptionUnsubscribe } from '@dozor/contracts/public';
import { PreviewFeed } from '@dozor/contracts/status-pages';
import { describe, expect, it } from 'vitest';
import { publicSet } from './descriptors.ts';
import { EventEmitter } from 'node:events';
import { RateLimiter } from '../../app/rate-limit.ts';
import { edgeMiddleware, publicRest } from './edge.ts';
import { calendarOf } from './days.ts';
import { buildComponents, buildIncidents, buildPreview, buildStatus, componentState, dayState, FEED_PARAMS, type FeedPage, type FeedRows, publicId, publicPageName, uptimeOf, worst } from './feed.ts';
import { confirmLink, hashListed, readLink, readLinkKeys, readLinkV2, signLink, UNSUBSCRIBE_HASHES, unsubscribeLink } from './links.ts';
// Test-only import of the worker's copy (as links.test.ts does): both read STATUS_LINK_KEYS by the same rules.
import { readLinkKeys as workerReadLinkKeys } from '../../../../worker/src/notifier/status/links.ts';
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
const CALENDAR = calendarOf(NOW, 'UTC', FEED_PARAMS.historyDays);

const page: FeedPage = {
  id: PAGE,
  name: 'Acme',
  components: [
    { id: '018f0000-0000-7000-8000-0000000000b1', name: 'API', serviceIds: [S1] },
    { id: '018f0000-0000-7000-8000-0000000000b2', name: 'Payments', serviceIds: [S2] },
  ],
};

const empty: FeedRows = { openIncidents: [], maintenance: [], updates: [], incidents: new Map(), calendar: CALENDAR, days: new Map() };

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

  it('components: 90 days oldest first, the dates of the calendar, uptime over the window; the answer passes the contract', () => {
    const rows: FeedRows = {
      ...empty,
      days: new Map([
        [
          S1,
          [
            { date: '2026-12-05', valid: 100, failed: 10, latencySum: 500, latencyCount: 5 },
            { date: '2026-09-07', valid: 100, failed: 0, latencySum: 0, latencyCount: 0 },
            { date: '2026-09-06', valid: 100, failed: 100, latencySum: 0, latencyCount: 0 },
            { date: '2026-12-06', valid: 100, failed: 100, latencySum: 0, latencyCount: 0 },
          ],
        ],
      ]),
    };
    const components = buildComponents(page, rows, NOW, FEED_PARAMS);
    expect(PublicComponent.array().safeParse(components).success).toBe(true);
    const api = components[0];
    expect(api?.days).toHaveLength(90);
    expect(api?.days[0]).toEqual({ date: '2026-09-07', uptime: 100, state: 'operational' });
    expect(api?.days[89]).toEqual({ date: '2026-12-05', uptime: 90, state: 'major_outage' });
    // the day before the window and a date after today are not counted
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
    expect(PublicId.safeParse(a).success).toBe(true);
  });

  it('preview: unknown days stay unknown, response time only when the page shows it', () => {
    const rows: FeedRows = { ...empty, days: new Map([[S1, [{ date: '2026-12-05', valid: 10, failed: 0, latencySum: 1000, latencyCount: 4 }]]]) };
    const shown = buildPreview(page, rows, NOW, FEED_PARAMS, true);
    const comps = shown['components'] as Record<string, { response_ms: number | null; days: string[] }>;
    expect(comps['018f0000-0000-7000-8000-0000000000b1']?.response_ms).toBe(250);
    expect(comps['018f0000-0000-7000-8000-0000000000b1']?.days[0]).toBe('unknown');
    const hidden = buildPreview(page, rows, NOW, FEED_PARAMS, false)['components'] as Record<string, { response_ms: number | null }>;
    expect(hidden['018f0000-0000-7000-8000-0000000000b1']?.response_ms).toBeNull();
    // the answer is the contract's (T-269: statusPages.preview moved to @dozor/contracts/status-pages)
    expect(PreviewFeed.safeParse(shown).success).toBe(true);
    expect(PreviewFeed.safeParse(buildPreview(page, empty, NOW, FEED_PARAMS, false)).success).toBe(true);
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

  // T-435 (found during T-121): the rules of the keyring of @dozor/crypto; the worker's copy follows the same table.
  describe.each([
    ['the API', readLinkKeys],
    ['the worker', workerReadLinkKeys],
  ])('keys, strict (%s)', (_copy, read) => {
    const key = randomBytes(32);
    const text = key.toString('base64');
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const message = (value: string): string => {
      try {
        read(value);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        expect(error.name).toBe('LinkKeyError');
        return error.message;
      }
      return 'accepted';
    };

    it('reads canonical keys, blanks around a key allowed, the bytes as given', () => {
      const keys = read(` ${text} ,\n${randomBytes(40).toString('base64')}`);
      expect(keys).toHaveLength(2);
      expect(keys?.[0]?.equals(key)).toBe(true);
      expect(read(Array.from({ length: 4 }, () => randomBytes(32).toString('base64')).join(','))).toHaveLength(4);
    });

    it('refuses what Buffer.from would skip or read leniently: junk, no padding, base64url, a respelled last character', () => {
      expect(message(`${text.slice(0, 10)}!${text.slice(10)}`)).toBe('STATUS_LINK_KEYS: key 1 is not canonical base64');
      expect(message(`${text.slice(0, 10)} ${text.slice(10)}`)).toMatch(/key 1 is not canonical/);
      expect(message(text.replace(/=+$/, ''))).toMatch(/key 1 is not canonical/);
      let urlKey = randomBytes(32);
      while (!/[+/]/.test(urlKey.toString('base64'))) urlKey = randomBytes(32);
      expect(message(`${urlKey.toString('base64url')}=`)).toMatch(/not canonical/);
      // 32 bytes are 44 characters with one `=`: the last character before it carries two bits of padding
      const last = text.at(-2) ?? 'A';
      expect(message(`${text.slice(0, -2)}${ALPHABET[ALPHABET.indexOf(last) ^ 1] ?? 'A'}=`)).toMatch(/not canonical/);
    });

    it('names the position of the bad key: an empty entry, a short key, a weak key; never a value', () => {
      expect(message(`${text},,${text}`)).toBe('STATUS_LINK_KEYS: key 2 is not canonical base64');
      expect(message(`${text},${randomBytes(31).toString('base64')}`)).toBe('STATUS_LINK_KEYS: key 2 is shorter than 32 bytes');
      expect(message(Array.from({ length: 5 }, () => text).join(','))).toBe('STATUS_LINK_KEYS: at most 4 keys');
      const typed = Buffer.from('correct horse battery staple 2026!').toString('base64');
      for (const weak of [Buffer.alloc(32).toString('base64'), Buffer.alloc(32, 7).toString('base64'), Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64'), typed]) {
        expect(message(`${text},${weak}`)).toMatch(/^STATUS_LINK_KEYS: key 2 is not random/);
        expect(message(`${text},${weak}`)).not.toContain(weak.slice(0, 12));
      }
      const junk = `${text.slice(0, 20)}*${text.slice(20)}`;
      expect(message(junk)).not.toContain(text.slice(0, 20));
    });
  });
});

describe('links v2 (T-270): checked against stored hashes, never against a key', () => {
  const ORG = '018f0000-0000-7000-8000-000000000003';
  const ref = { orgId: ORG, pageId: PAGE, subscriberId: SUB };
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  /** The same bytes, another spelling: the lowest bit of the last character is padding in both parts. */
  const respell = (part: string): string => `${part.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(part.at(-1) ?? 'A') ^ 1] ?? 'A'}`;

  it('a confirmation link is random: two requests, two tokens and hashes; it reads back its ids and only as a confirmation', () => {
    const one = confirmLink(ref);
    const two = confirmLink(ref);
    expect(one.token).not.toBe(two.token);
    expect(one.hash.equals(two.hash)).toBe(false);
    expect(one.token.length).toBeLessThanOrEqual(300);
    expect(readLinkV2(one.token, 'confirm')).toEqual({ purpose: 'confirm', ...ref, hash: one.hash });
    expect(readLinkV2(one.token, 'unsubscribe')).toBeNull();
    expect(readLink([randomBytes(32)], one.token, 'confirm')).toBeNull();
  });

  it('an unsubscribe link is the same under one first key, another under another; never without a key or with a bad id', () => {
    const key = randomBytes(32);
    const link = unsubscribeLink([key], ref);
    expect(unsubscribeLink([key, randomBytes(32)], ref)).toEqual(link);
    expect(unsubscribeLink([randomBytes(32), key], ref).token).not.toBe(link.token);
    expect(readLinkV2(link.token, 'unsubscribe')).toEqual({ purpose: 'unsubscribe', ...ref, hash: link.hash });
    expect(readLinkV2(link.token, 'confirm')).toBeNull();
    expect(() => unsubscribeLink([], ref)).toThrow(TypeError);
    expect(() => unsubscribeLink([key], { ...ref, orgId: 'x' })).toThrow(TypeError);
    expect(() => confirmLink({ ...ref, subscriberId: SUB.toUpperCase() })).toThrow(TypeError);
  });

  it('malformed, re-spelled or v1 tokens are not read', () => {
    const { token } = confirmLink(ref);
    const [, body = '', secret = ''] = token.split('.');
    expect(readLinkV2(`v2.${respell(body)}.${secret}`, 'confirm')).toBeNull();
    expect(readLinkV2(`v2.${body}.${respell(secret)}`, 'confirm')).toBeNull();
    const v1 = signLink([randomBytes(32)], { purpose: 'confirm', pageId: PAGE, subscriberId: SUB, issuedAt: 1 });
    for (const bad of [undefined, null, 42, '', 'v2..', `${token}x`, ` ${token}`, token.replace('v2.', 'v1.'), token.replace('v2.', 'V2.'), v1, token.slice(0, -1)]) {
      expect(readLinkV2(bad, 'confirm')).toBeNull();
    }
    // a purpose byte that is neither
    const payload = Buffer.from(body, 'base64url');
    payload[0] = 3;
    expect(readLinkV2(`v2.${payload.toString('base64url')}.${secret}`, 'confirm')).toBeNull();
    expect(readLinkV2(`v2.${payload.toString('base64url')}.${secret}`, 'unsubscribe')).toBeNull();
  });

  it('the hash binds the ids: the secret of one subscriber with the ids of another hashes to something not stored', () => {
    const mine = unsubscribeLink([randomBytes(32)], ref);
    const [, body = '', secret = ''] = mine.token.split('.');
    const payload = Buffer.from(body, 'base64url');
    payload[48] = (payload[48] ?? 0) ^ 1;
    const forged = readLinkV2(`v2.${payload.toString('base64url')}.${secret}`, 'unsubscribe');
    expect(forged?.subscriberId).not.toBe(SUB);
    expect(forged !== null && hashListed(forged.hash, [mine.hash])).toBe(false);
  });

  it('hashListed: every stored hash is compared; an empty list, NULL, other types and lengths, other hashes are false', () => {
    const hashes = Array.from({ length: UNSUBSCRIBE_HASHES }, () => randomBytes(32));
    for (const hash of hashes) expect(hashListed(hash, hashes)).toBe(true);
    expect(hashListed(randomBytes(32), hashes)).toBe(false);
    const first = hashes[0] ?? randomBytes(32);
    expect(hashListed(first, [])).toBe(false);
    for (const bad of [null, undefined, '', Buffer.alloc(0), first.subarray(1), Buffer.concat([first, Buffer.alloc(1)]), first.toString('hex'), [first], Buffer.concat(hashes)]) {
      expect(hashListed(first, [bad])).toBe(false);
    }
    // a malformed entry next to the right one does not hide it
    expect(hashListed(first, [null, 'x', first])).toBe(true);
    // a hash of another length never matches, not even a prefix
    expect(hashListed(first.subarray(0, 31), [first.subarray(0, 31)])).toBe(false);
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

  it('T-269: the feed, confirm and unsubscribe are the contract descriptors under both prefixes', () => {
    const a = publicSet('/public/v1');
    const b = publicSet('/api/public/v1');
    expect(a.feed).toBe(publicFeed);
    expect(a.confirm).toBe(publicSubscriptionConfirm);
    expect(a.unsubscribe).toBe(publicSubscriptionUnsubscribe);
    expect(b.feed).toMatchObject({ id: 'public.feed.api', path: '/api/public/v1/{page}/feed.rss' });
    expect(b.feed.responses[0]?.contentType).toBe('application/rss+xml');
    expect(b.unsubscribe.id).toBe('public.subscription.unsubscribe.api');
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

describe('the page name in the status answer (T-295)', () => {
  it('is the stored name, first key of the answer, and passes the contract', () => {
    const status = buildStatus(page, empty, NOW, FEED_PARAMS);
    expect(status.name).toBe('Acme');
    expect(Object.keys(status)).toEqual(['name', 'state', 'incidents', 'maintenance']);
    expect(PublicStatus.parse(status).name).toBe('Acme');
  });

  it('a name the editor changed is the new one in the next answer (no name kept apart from the page row)', () => {
    expect(buildStatus({ ...page, name: 'Acme Status' }, empty, NOW, FEED_PARAMS).name).toBe('Acme Status');
  });

  it('cut to 120 UTF-16 units without splitting a character; exactly 120 stays whole', () => {
    expect(publicPageName('n'.repeat(120))).toBe('n'.repeat(120));
    const cut = publicPageName(`${'n'.repeat(119)}${EMOJI}`);
    expect(cut).toBe('n'.repeat(119));
    expect(publicPageName(`${'n'.repeat(118)}${EMOJI}tail`)).toBe(`${'n'.repeat(118)}${EMOJI}`);
    const status = buildStatus({ ...page, name: `${'n'.repeat(119)}${EMOJI}` }, empty, NOW, FEED_PARAMS);
    expect(PublicStatus.safeParse(status).success).toBe(true);
    expect(JSON.stringify(status)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('a name that cannot be shown is left out (the client shows the slug), never a 500 of the answer check', () => {
    for (const bad of ['', '   ', ' ', '\t\n', `${' '.repeat(119)}${EMOJI}`]) {
      expect(publicPageName(bad), JSON.stringify(bad)).toBeUndefined();
      const status = buildStatus({ ...page, name: bad }, empty, NOW, FEED_PARAMS);
      expect('name' in status, JSON.stringify(bad)).toBe(false);
      expect(PublicStatus.safeParse(status).success).toBe(true);
    }
  });

  it('markup is text: the API sends it as it is stored (JSON), the status page escapes it', () => {
    const name = '<img src=x onerror=alert(1)> & "Acme"';
    expect(buildStatus({ ...page, name }, empty, NOW, FEED_PARAMS).name).toBe(name);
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
  const request = (method: string, url: string, headers: Record<string, string> = {}) =>
    Object.assign(new EventEmitter(), { method, url, headers, socket: { remoteAddress: '203.0.113.7' } });

  function edge(address = new RateLimiter({ limit: 2, windowMs: 60_000 })) {
    return edgeMiddleware({ prefixes: ['/public/v1'], addressLimiter: address, now: () => NOW });
  }

  it('POSTs above the address window are refused with 429 before the handler; GETs are not counted', () => {
    const mw = edge();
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

  it('the RSS feed is not answered at the edge (T-269: a route of the controller); it gets the cache and CORS headers and passes', () => {
    const mw = edge();
    const res = response();
    let passed = 0;
    mw(request('GET', '/public/v1/acme/feed.rss') as never, res as never, () => (passed += 1));
    mw(request('HEAD', '/public/v1/acme/feed.rss') as never, response() as never, () => (passed += 1));
    expect(passed).toBe(2);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['content-type']).toBeUndefined();
  });

  it('a preflight is answered with 204 and the CORS headers; other paths pass untouched', () => {
    const mw = edge();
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

  // T-435 (found during T-121): CORS for reads only, so no other site makes its visitors' browsers send subscribe POSTs.
  const preflight = (asked: string, url = '/public/v1/acme/subscribe') => {
    const res = response();
    let passed = false;
    edge()(request('OPTIONS', url, { origin: 'https://other.example', 'access-control-request-method': asked }) as never, res as never, () => (passed = true));
    return { res, passed };
  };
  const corsHeaders = (res: FakeResponse): string[] => Object.keys(res.headers).filter((name) => name.startsWith('access-control-'));

  it('a preflight for POST (or any method but GET and HEAD) gets 204 without a single CORS header', () => {
    for (const asked of ['POST', 'post', 'PUT', 'DELETE', 'PATCH', 'GET, POST', 'get', '']) {
      const { res, passed } = preflight(asked);
      expect(passed, asked).toBe(false);
      expect(res.statusCode, asked).toBe(204);
      expect(corsHeaders(res), asked).toEqual([]);
      expect(res.headers['vary']).toBe('Origin, Access-Control-Request-Method');
    }
  });

  it('a preflight for GET or HEAD, and an OPTIONS that is no preflight, get the read answer: GET and HEAD only', () => {
    for (const asked of ['GET', 'HEAD']) {
      const { res } = preflight(asked, '/public/v1/acme/status');
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-methods']).toBe('GET, HEAD');
      expect(res.headers['access-control-max-age']).toBe('600');
    }
    const plain = response();
    edge()(request('OPTIONS', '/public/v1/acme/status') as never, plain as never, () => undefined);
    expect(plain.headers['access-control-allow-methods']).toBe('GET, HEAD');
    expect(plain.headers['access-control-allow-methods']).not.toContain('POST');
  });

  it('a POST answer (and any method but GET and HEAD) carries no allow-origin; it still reaches its route and the address window', () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = response();
      let passed = false;
      edge()(request(method, '/public/v1/acme/subscribe', { origin: 'https://other.example' }) as never, res as never, () => (passed = true));
      expect(passed, method).toBe(true);
      expect(res.headers['access-control-allow-origin'], method).toBeUndefined();
      expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    }
    const limited = new RateLimiter({ limit: 1, windowMs: 60_000 });
    edge(limited)(request('POST', '/public/v1/acme/subscribe') as never, response() as never, () => undefined);
    const refused = response();
    edge(limited)(request('POST', '/public/v1/acme/subscribe') as never, refused as never, () => undefined);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
    for (const method of ['GET', 'HEAD']) {
      const res = response();
      edge()(request(method, '/public/v1/acme/badge.svg') as never, res as never, () => undefined);
      expect(res.headers['access-control-allow-origin'], method).toBe('*');
    }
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
});
