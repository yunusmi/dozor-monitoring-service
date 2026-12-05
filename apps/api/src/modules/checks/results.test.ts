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
  it('round-trips a raw position (time, environment, location) and an aggregate one (bucket)', () => {
    const raw = decodeResultsCursor(encodeResultsCursor(NOW, ENV, 'fra'), true);
    expect(raw).toEqual({ at: NOW, envId: ENV, location: 'fra' });
    expect(decodeResultsCursor(encodeResultsCursor(NOW), false).at).toEqual(NOW);
  });
  it('refuses what the server did not make, and a cursor of the other kind', () => {
    for (const bad of ['', '!!', Buffer.from('nope').toString('base64url'), Buffer.from('["2026-12-05","x","y"]').toString('base64url'), Buffer.from(`["${NOW.toISOString()}","x","fra"]`).toString('base64url')]) {
      expect(refused(() => decodeResultsCursor(bad, true)), bad).toBe('query.cursor');
    }
    expect(refused(() => decodeResultsCursor(encodeResultsCursor(NOW), true))).toBe('query.cursor');
    expect(refused(() => decodeResultsCursor(encodeResultsCursor(NOW, ENV, 'fra'), false))).toBe('query.cursor');
  });
});

describe('results: nothing in view', () => {
  it('reads nothing at all when the caller sees none of the environments', async () => {
    const tenant = { orgId: ENV, query: () => Promise.reject(new Error('must not query')) } as unknown as Tenant;
    const input = { checkId: ENV, envIds: [], from: undefined, to: undefined, now: NOW, cursor: undefined, limit: 50 };
    expect(await readResults(tenant, { ...input, step: undefined })).toEqual({ step: null, next_cursor: null, points: [] });
    expect(await readResults(tenant, { ...input, step: '1h' })).toEqual({ step: '1h', next_cursor: null, points: [] });
  });
});
