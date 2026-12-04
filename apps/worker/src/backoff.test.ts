import { describe, expect, it } from 'vitest';
import { backoffCeiling, backoffDelay, RECONNECT_BACKOFF } from './backoff.ts';

const options = { initialMs: 100, maxMs: 1_000, factor: 2 };

describe('backoff', () => {
  it('grows by the factor and stops at the cap', () => {
    expect([1, 2, 3, 4, 5, 6].map((attempt) => backoffCeiling(attempt, options))).toEqual([100, 200, 400, 800, 1000, 1000]);
    expect(backoffCeiling(10_000, options)).toBe(1_000);
  });

  it('keeps the delay between half the ceiling and the ceiling', () => {
    expect(backoffDelay(3, options, () => 0)).toBe(200);
    expect(backoffDelay(3, options, () => 0.999_999)).toBe(400);
    expect(backoffDelay(3, options, () => 0.5)).toBe(300);
  });

  it('never returns more than the cap or less than half of the first step, whatever the random source says', () => {
    for (const r of [-1, 2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const delay = backoffDelay(50, RECONNECT_BACKOFF, () => r);
      expect(delay).toBeGreaterThanOrEqual(RECONNECT_BACKOFF.maxMs / 2);
      expect(delay).toBeLessThanOrEqual(RECONNECT_BACKOFF.maxMs);
    }
    expect(backoffDelay(1, options, () => 0)).toBe(50);
  });

  it('refuses attempts below 1 and broken options', () => {
    expect(() => backoffCeiling(0, options)).toThrow(RangeError);
    expect(() => backoffCeiling(1.5, options)).toThrow(RangeError);
    expect(() => backoffCeiling(1, { initialMs: 10, maxMs: 5, factor: 2 })).toThrow(RangeError);
    expect(() => backoffCeiling(1, { initialMs: 10, maxMs: 50, factor: 0.5 })).toThrow(RangeError);
  });
});
