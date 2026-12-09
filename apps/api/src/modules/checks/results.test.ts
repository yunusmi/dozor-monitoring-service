import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { decodeResultsCursor, encodeResultsCursor, MAX_SPAN_MS, readResults, windowOf } from './results.ts';
import type { Tenant } from './store.ts';

const NOW = new Date('2026-12-05T10:00:00.000Z');
const ENV = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const refused = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error.field ?? error.message;
    throw error;
  }
  return undefined;
};

describe('results: the window', () => {
  it('defaults to the last day of raw points, a week of hours and 30 days of days', () => {
    expect(windowOf({ from: undefined, to: undefined, now: NOW, step: undefined }).from.toISOString()).toBe('2026-12-04T10:00:00.000Z');
    expect(windowOf({ from: undefined, to: undefined, now: NOW, step: '1h' }).from.toISOString()).toBe('2026-11-28T10:00:00.000Z');
    expect(windowOf({ from: undefined, to: undefined, now: NOW, step: '1d' }).from.toISOString()).toBe('2026-11-05T10:00:00.000Z');
  });
  it('refuses an empty or reversed window and one longer than the data is kept', () => {
    expect(refused(() => windowOf({ from: NOW, to: NOW, now: NOW, step: undefined }))).toBe('query.from');
    expect(refused(() => windowOf({ from: new Date(NOW.getTime() + 1), to: NOW, now: NOW, step: '1m' }))).toBe('query.from');
    expect(refused(() => windowOf({ from: new Date(NOW.getTime() - MAX_SPAN_MS['1m'] - 1), to: NOW, now: NOW, step: '1m' }))).toBe('query.from');
    expect(refused(() => windowOf({ from: new Date(NOW.getTime() - MAX_SPAN_MS['1m']), to: NOW, now: NOW, step: '1m' }))).toBeUndefined();
  });
});

describe('results: the cursor', () => {
  const FROM = new Date('2026-12-04T10:00:00.000Z');
  const raw = { kind: 'raw', from: FROM, to: NOW, at: NOW, envId: ENV, location: 'fra', outcome: 'no_data' } as const;
  it('round-trips a raw position (time, environment, location, outcome) with its window, and an aggregate one', () => {
    expect(decodeResultsCursor(encodeResultsCursor(raw), 'raw')).toEqual(raw);
    const agg = { ...raw, kind: '1h', envId: '', location: '', outcome: 'ok' } as const;
    expect(decodeResultsCursor(encodeResultsCursor(agg), '1h')).toEqual(agg);
  });
  it('refuses what the server did not make, a cursor of another kind and an unknown outcome', () => {
    const forge = (parts: unknown[]): string => Buffer.from(JSON.stringify(parts)).toString('base64url');
    const t = NOW.toISOString();
    for (const bad of ['', '!!', Buffer.from('nope').toString('base64url'), forge(['raw', t, t, t, 'x', 'fra', 'ok']), forge(['raw', t, t, t, ENV, 'fra', 'weird']), forge(['raw', '2026-12-05', t, t, ENV, 'fra', 'ok'])]) {
      expect(refused(() => decodeResultsCursor(bad, 'raw')), bad).toBe('query.cursor');
    }
    expect(refused(() => decodeResultsCursor(encodeResultsCursor(raw), '1h'))).toBe('query.cursor');
    expect(refused(() => decodeResultsCursor(encodeResultsCursor({ ...raw, kind: '1h' }), '1m'))).toBe('query.cursor');
  });
  it('the window of the cursor holds the next pages still; what the request names wins', () => {
    const w = windowOf({ from: undefined, to: undefined, now: new Date(NOW.getTime() + 5 * 60_000), step: undefined }, raw);
    expect([w.from, w.to]).toEqual([FROM, NOW]);
    const own = windowOf({ from: undefined, to: new Date(NOW.getTime() - 1000), now: NOW, step: undefined }, raw);
    expect(own.from).toEqual(FROM);
  });
});

describe('results: the certificate of SSL points (K4, T-350)', () => {
  const base = { time: new Date('2026-12-05T09:00:00.000Z'), env_id: ENV, location: 'fra', outcome: 'ok', latency_ms: 40, status: null, error: null };
  const leaf = { issuer: 'CN=R11', valid_to: '2026-12-15T10:00:00.000Z' };
  const stub = (rows: Record<string, unknown>[]) => {
    const sql: string[] = [];
    const tenant = { orgId: ENV, query: (text: string) => { sql.push(text); return Promise.resolve(rows); } } as unknown as Tenant;
    return { tenant, sql };
  };
  const input = { checkId: ENV, envIds: [ENV], from: undefined, to: undefined, now: NOW, step: undefined, cursor: undefined, limit: 50 };

  it('an SSL check: each raw point carries its certificate, days left counted on `now`; only the parts of the payload are selected', async () => {
    const { tenant, sql } = stub([
      { ...base, p_kind: 'ssl', p_chain: 'array', p_leaf: leaf, p_tls: 'TLSv1.3' },
      { ...base, time: new Date('2026-12-05T08:00:00.000Z'), outcome: 'fail', error: 'ECONNREFUSED', p_kind: 'ssl', p_chain: null, p_leaf: null, p_tls: null },
    ]);
    const page = await readResults(tenant, { ...input, ssl: true });
    expect(page.points.map((p) => ('cert' in p ? p.cert : 'absent'))).toEqual([
      { issuer: 'CN=R11', valid_to: '2026-12-15T10:00:00.000Z', days_left: 10, san: null, tls: 'TLSv1.3' },
      null,
    ]);
    expect(sql[0]).toContain("r.payload #> '{details,chain,0}'");
    expect(sql[0]).not.toMatch(/r\.payload\s*(,|FROM)/);
  });

  it('any other kind: no cert key and no payload read at all', async () => {
    const { tenant, sql } = stub([{ ...base, p_kind: 'ssl', p_chain: 'array', p_leaf: leaf, p_tls: 'TLSv1.3' }]);
    const page = await readResults(tenant, { ...input, ssl: false });
    expect(page.points[0]).not.toHaveProperty('cert');
    expect(sql[0]).not.toContain('payload');
  });
});

describe('results: nothing in view', () => {
  it('reads nothing at all when the caller sees none of the environments', async () => {
    const tenant = { orgId: ENV, query: () => Promise.reject(new Error('must not query')) } as unknown as Tenant;
    const input = { checkId: ENV, ssl: false, envIds: [], from: undefined, to: undefined, now: NOW, cursor: undefined, limit: 50 };
    expect(await readResults(tenant, { ...input, step: undefined })).toEqual({ step: null, next_cursor: null, points: [] });
    expect(await readResults(tenant, { ...input, step: '1h' })).toEqual({ step: '1h', next_cursor: null, points: [] });
  });
});
