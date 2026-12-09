import { describe, expect, it } from 'vitest';
import { API_OUTCOME_ACTIONS, covers, decide, REVERIFY_ACTIONS, streakOf } from './decide.ts';
import { INTERIM_REVERIFY_PARAMS, validParams } from './params.ts';

const H = 60 * 60 * 1000;
const GRACE = 72 * H;
const CONFIRMED = new Date('2026-01-01T00:00:00.000Z');
const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const open = { kind: 'open', since: T0 } as const;
const none = { kind: 'none' } as const;

describe('streakOf', () => {
  const missing = (since: unknown) => ({ action: REVERIFY_ACTIONS.missing, since });

  it('no entry, a restored or a released entry: no streak', () => {
    expect(streakOf(undefined, CONFIRMED)).toEqual(none);
    expect(streakOf({ action: REVERIFY_ACTIONS.restored, since: null }, CONFIRMED)).toEqual(none);
    expect(streakOf({ action: REVERIFY_ACTIONS.released, since: new Date(T0).toISOString() }, CONFIRMED)).toEqual(none);
  });

  it('an API look that found the proof (the SQL picks only outcome verified) ends a streak', () => {
    for (const action of API_OUTCOME_ACTIONS) expect(streakOf({ action, since: null }, CONFIRMED)).toEqual(none);
    expect(API_OUTCOME_ACTIONS).toEqual(['domains.verify.outcome', 'statusPages.verifyDomain.outcome']);
  });

  it('a missing entry opens a streak since its time', () => {
    expect(streakOf(missing(new Date(T0).toISOString()), CONFIRMED)).toEqual(open);
  });

  it('a missing time that is absent or malformed is no streak (the wait starts again)', () => {
    for (const since of [null, undefined, '', 'yesterday', 42, 'NaN']) expect(streakOf(missing(since), CONFIRMED)).toEqual(none);
  });

  it('a streak older than the current confirmation is no streak; exactly at the confirmation it counts', () => {
    expect(streakOf(missing(new Date(CONFIRMED.getTime() - 1).toISOString()), CONFIRMED)).toEqual(none);
    expect(streakOf(missing(CONFIRMED.toISOString()), CONFIRMED)).toEqual({ kind: 'open', since: CONFIRMED.getTime() });
  });

  it('refuses an invalid confirmation time', () => {
    expect(() => streakOf(undefined, new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe('decide', () => {
  it('no answer never changes anything, with or without a streak, however long', () => {
    expect(decide('unreachable', none, T0, GRACE)).toEqual({ kind: 'keep' });
    expect(decide('unreachable', open, T0 + 100 * GRACE, GRACE)).toEqual({ kind: 'keep' });
  });

  it('proof there: nothing without a streak, restored with one', () => {
    expect(decide('verified', none, T0, GRACE)).toEqual({ kind: 'keep' });
    expect(decide('verified', open, T0 + GRACE, GRACE)).toEqual({ kind: 'restored', since: T0 });
  });

  it('proof gone the first time: a streak starts now, nothing is released', () => {
    expect(decide('not_found', none, T0, GRACE)).toEqual({ kind: 'missing', since: T0 });
    expect(decide('not_found', none, T0, 0)).toEqual({ kind: 'missing', since: T0 });
  });

  it('proof still gone: kept before the grace, released exactly at it and after', () => {
    expect(decide('not_found', open, T0 + GRACE - 1, GRACE)).toEqual({ kind: 'keep' });
    expect(decide('not_found', open, T0 + GRACE, GRACE)).toEqual({ kind: 'release', since: T0 });
    expect(decide('not_found', open, T0 + GRACE + 1, GRACE)).toEqual({ kind: 'release', since: T0 });
  });

  it('a streak time in the future is kept (clocks)', () => {
    expect(decide('not_found', { kind: 'open', since: T0 + H }, T0, 0)).toEqual({ kind: 'keep' });
    expect(decide('not_found', { kind: 'open', since: T0 + H }, T0 + H, 0)).toEqual({ kind: 'release', since: T0 + H });
  });

  it('an unknown look is no answer', () => {
    expect(decide('maybe' as unknown as 'verified', open, T0 + 10 * GRACE, GRACE)).toEqual({ kind: 'keep' });
  });

  it('refuses an invalid time or grace', () => {
    expect(() => decide('not_found', open, Number.NaN, GRACE)).toThrow(RangeError);
    expect(() => decide('not_found', open, T0, -1)).toThrow(RangeError);
    expect(() => decide('not_found', open, T0, Number.NaN)).toThrow(RangeError);
    expect(() => decide('not_found', open, T0, 1.5)).toThrow(RangeError);
  });
});

describe('covers', () => {
  it('DNS covers itself and names below it, never a name that only ends the same', () => {
    const dns = { domain: 'example.com', method: 'dns' } as const;
    expect(covers(dns, 'example.com')).toBe(true);
    expect(covers(dns, 'status.example.com')).toBe(true);
    expect(covers(dns, 'badexample.com')).toBe(false);
    expect(covers(dns, 'example.com.evil.org')).toBe(false);
    expect(covers(dns, '')).toBe(false);
  });

  it('a file covers only its host', () => {
    const file = { domain: 'example.com', method: 'file' } as const;
    expect(covers(file, 'example.com')).toBe(true);
    expect(covers(file, 'status.example.com')).toBe(false);
  });
});

describe('params', () => {
  it('the interim values: a look every 6 hours, a release after 72 hours', () => {
    expect(INTERIM_REVERIFY_PARAMS).toEqual({ intervalMs: 6 * H, graceMs: 72 * H });
    expect(validParams(INTERIM_REVERIFY_PARAMS)).toEqual(INTERIM_REVERIFY_PARAMS);
  });

  it('refuses values out of bounds or not integers', () => {
    for (const intervalMs of [59_999, 31 * 24 * H, 1.5, Number.NaN]) expect(() => validParams({ intervalMs, graceMs: GRACE })).toThrow(RangeError);
    for (const graceMs of [-1, 91 * 24 * H, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => validParams({ intervalMs: H, graceMs })).toThrow(RangeError);
    expect(validParams({ intervalMs: 60_000, graceMs: 0 })).toEqual({ intervalMs: 60_000, graceMs: 0 });
  });
});
