import { describe, expect, it } from 'vitest';
import { SEARCH_DEFAULT_LIMIT, SEARCH_KINDS, SEARCH_MAX_LIMIT, SEARCH_QUERY_MAX, SearchHit, SearchQuery, SearchResult, endpoints, searchGet } from './index.ts';

const ENV = '0190a5b0-0000-7000-8000-00000000000a';
const ID = '0190a5b0-0000-7000-8000-0000000000a1';

const hit = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'service',
  id: ID,
  title: 'gateway',
  env_id: ENV,
  env_name: 'production',
  service_id: null,
  service_name: null,
  number: null,
  status: null,
  ...over,
});

describe('GET /search query', () => {
  it('takes the text, an optional environment and a limit with the default of the palette', () => {
    expect(SearchQuery.parse({ q: 'gate' })).toEqual({ q: 'gate', limit: SEARCH_DEFAULT_LIMIT });
    expect(SearchQuery.parse({ q: 'gate', env: ENV, limit: '20' })).toEqual({ q: 'gate', env: ENV, limit: 20 });
    expect(SearchQuery.parse({ q: 'x', limit: String(SEARCH_MAX_LIMIT) }).limit).toBe(SEARCH_MAX_LIMIT);
    expect(SearchQuery.parse({ q: 'x', limit: '1' }).limit).toBe(1);
  });

  it('refuses a missing, empty, blank, too long or broken text', () => {
    for (const q of [undefined, '', '   ', '\t\n', 'a'.repeat(SEARCH_QUERY_MAX + 1), 'a\u0000b', 'a\uD800b']) {
      expect(SearchQuery.safeParse(q === undefined ? {} : { q }).success, JSON.stringify(q)).toBe(false);
    }
    expect(SearchQuery.safeParse({ q: 'a'.repeat(SEARCH_QUERY_MAX) }).success).toBe(true);
  });

  it('refuses a limit out of bounds or not a plain number, an environment that is no uuid, and unknown keys', () => {
    for (const limit of ['0', String(SEARCH_MAX_LIMIT + 1), '-1', '1.5', '1e1', '', ' 5', '05', 'NaN']) {
      expect(SearchQuery.safeParse({ q: 'a', limit }).success, limit).toBe(false);
    }
    expect(SearchQuery.safeParse({ q: 'a', env: 'production' }).success).toBe(false);
    expect(SearchQuery.safeParse({ q: 'a', kind: 'service' }).success).toBe(false);
  });
});

describe('GET /search answer', () => {
  it('reads every kind with its fields', () => {
    const items = [
      hit(),
      hit({ type: 'incident', title: 'gateway: /health 503', number: 147, status: 'triggered' }),
      hit({ type: 'check', title: 'GET /health', service_id: ID, service_name: 'gateway' }),
      hit({ type: 'schedule', title: 'Основное', env_id: null, env_name: null }),
    ];
    expect(SearchResult.parse({ items, truncated: false }).items.map((i) => i.type)).toEqual([...SEARCH_KINDS]);
  });

  it('tolerates fields of a newer server and drops them', () => {
    const parsed = SearchHit.parse(hit({ score: 3 }));
    expect('score' in parsed).toBe(false);
  });

  it('is bounded: at most SEARCH_MAX_LIMIT hits, no blank or overlong title, no unknown kind, no number below 1', () => {
    expect(SearchResult.safeParse({ items: Array.from({ length: SEARCH_MAX_LIMIT + 1 }, () => hit()), truncated: true }).success).toBe(false);
    expect(SearchHit.safeParse(hit({ title: ' ' })).success).toBe(false);
    expect(SearchHit.safeParse(hit({ title: 'a'.repeat(301) })).success).toBe(false);
    expect(SearchHit.safeParse(hit({ type: 'agent' })).success).toBe(false);
    expect(SearchHit.safeParse(hit({ type: 'incident', number: 0 })).success).toBe(false);
    expect(SearchResult.safeParse({ items: [] }).success).toBe(false);
  });

  it('the endpoint: GET for a viewer, people only, object-scoped reading, no key, no audit', () => {
    expect(endpoints).toEqual([searchGet]);
    expect(searchGet.method).toBe('GET');
    expect(searchGet.minRole).toBe('viewer');
    expect(searchGet.action).toBe('services.view');
    expect(searchGet.auth.map((a) => a.kind)).toEqual(['session', 'bearer']);
    expect([searchGet.idempotent, searchGet.audited, searchGet.storeResponse]).toEqual([false, false, false]);
  });
});
