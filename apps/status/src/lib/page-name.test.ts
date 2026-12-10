// The page name (T-295): what a status answer gives, the header mark, and the read the subscribe/subscription pages make for it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearReadCache, type PublicStatus } from './api';
import { headerName, markOf, nameOf, pageName } from './page-name';

const base: PublicStatus = { state: 'operational', incidents: [], maintenance: [] };

describe('nameOf', () => {
  it('the name of a good (or stale) answer', () => {
    expect(nameOf({ ok: true, data: { ...base, name: 'Acme Status' } }, 'acme')).toBe('Acme Status');
    expect(nameOf({ ok: true, data: { ...base, name: 'Acme Status' }, stale: true }, 'acme')).toBe('Acme Status');
  });

  it('the fallback (the slug) without a name, for a 404, a failure or no answer', () => {
    expect(nameOf({ ok: true, data: base }, 'acme')).toBe('acme');
    expect(nameOf({ ok: false, status: 404, code: 'not_found', field: null }, 'acme')).toBe('acme');
    expect(nameOf({ ok: false, status: 0, code: null, field: null }, 'acme')).toBe('acme');
    expect(nameOf(null, 'acme')).toBe('acme');
    expect(pageName('acme')).toBe('acme');
  });

  it('markup stays text here (Astro escapes it where it is printed)', () => {
    expect(nameOf({ ok: true, data: { ...base, name: '<b>x</b>' } }, 'acme')).toBe('<b>x</b>');
  });
});

describe('markOf', () => {
  it('the first letter, upper case, after leading blanks', () => {
    expect(markOf('acme')).toBe('A');
    expect(markOf('  dozor')).toBe('D');
    expect(markOf('ёлка')).toBe('Ё');
    expect(markOf('<script>')).toBe('<');
    expect(markOf('')).toBe('');
    expect(markOf('   ')).toBe('');
  });

  it('a whole grapheme: an emoji (two UTF-16 units), a ZWJ sequence, a letter with a combining mark, a flag', () => {
    expect(markOf('\u{1F525} Fire')).toBe('\u{1F525}');
    expect(markOf('\u{1F468}‍\u{1F4BB} dev')).toBe('\u{1F468}‍\u{1F4BB}');
    expect(markOf('école')).toBe('É');
    expect(markOf('\u{1F1F7}\u{1F1FA} ru')).toBe('\u{1F1F7}\u{1F1FA}');
    expect(markOf('\u{1F525}')).not.toMatch(/^[\uD800-\uDBFF]$/);
  });
});

describe('headerName (status answer through the read cache)', () => {
  const urls: string[] = [];
  let reply: () => Promise<Response>;

  beforeEach(() => {
    clearReadCache();
    urls.length = 0;
    vi.stubGlobal('fetch', (url: string) => {
      urls.push(url);
      return reply();
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearReadCache();
  });

  const json = (status: number, body: unknown): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('reads the status once; the next header of the same page takes it from the cache', async () => {
    reply = () => json(200, { ...base, name: 'Acme Status' });
    expect(await headerName('acme', '127.0.0.1')).toBe('Acme Status');
    expect(await headerName('acme', '127.0.0.1')).toBe('Acme Status');
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/public\/v1\/acme\/status$/);
  });

  it('an unknown page: the slug, and the cached 404 costs no second read', async () => {
    reply = () => json(404, { error: { code: 'not_found', message: 'no such status page' } });
    expect(await headerName('nobody', null)).toBe('nobody');
    expect(await headerName('nobody', null)).toBe('nobody');
    expect(urls).toHaveLength(1);
  });

  it('a failing API: the slug, and a failure of a moment ago is not tried again', async () => {
    reply = () => json(503, { error: { code: 'unavailable', message: 'down' } });
    expect(await headerName('down', null)).toBe('down');
    expect(await headerName('down', null)).toBe('down');
    expect(urls).toHaveLength(1);
    reply = () => Promise.reject(new Error('connection refused'));
    expect(await headerName('gone', null)).toBe('gone');
    expect(urls).toHaveLength(2);
  });

  it('an answer that breaks the contract (a name too long, blank or not text) never shows: the slug', async () => {
    for (const [slug, name] of [
      ['long-name', 'n'.repeat(121)],
      ['blank-name', '   '],
      ['number-name', 42],
    ] as const) {
      reply = () => json(200, { ...base, name });
      expect(await headerName(slug, null), slug).toBe(slug);
    }
  });

  it('an answer without a name (an API before T-295): the fallback', async () => {
    reply = () => json(200, base);
    expect(await headerName('old-api', null)).toBe('old-api');
    expect(await headerName('old-api', null, 'given')).toBe('given');
  });
});
