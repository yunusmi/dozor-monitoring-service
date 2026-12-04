// The prefetch cap of the consumer (T-171 review N1): runs in flight never ask the runner for more runs than it has threads.
// The channel side (the prefetch each location channel gets) is in consumer-channel.test.ts.
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.ts';
import { inProcessRunner } from '../runner/runner.ts';
import { memoryClaims } from './claims.ts';
import { DEFAULT_PREFETCH, prefetchWithin, RunCapacityError, RunConsumer } from './consumer.ts';

describe('prefetchWithin', () => {
  it('caps the prefetch per location at floor(maxRuns / locations)', () => {
    expect(prefetchWithin(16, 3, 24)).toBe(8);
    expect(prefetchWithin(16, 3, 25)).toBe(8);
    expect(prefetchWithin(16, 3, 26)).toBe(8);
    expect(prefetchWithin(16, 3, 27)).toBe(9);
    expect(prefetchWithin(16, 3, 48)).toBe(16);
    expect(prefetchWithin(16, 3, 256)).toBe(16);
    expect(prefetchWithin(16, 1, 16)).toBe(16);
    expect(prefetchWithin(16, 1, 15)).toBe(15);
    // exactly one run per location
    expect(prefetchWithin(16, 3, 3)).toBe(1);
  });

  it('all locations at their prefetch never exceed maxRuns, and the cap takes all it may', () => {
    for (let maxRuns = 1; maxRuns <= 64; maxRuns += 1) {
      for (const locations of [1, 2, 3]) {
        if (maxRuns < locations) continue;
        for (const prefetch of [1, 4, 16, 256]) {
          const capped = prefetchWithin(prefetch, locations, maxRuns);
          expect(capped * locations).toBeLessThanOrEqual(maxRuns);
          expect(capped).toBeLessThanOrEqual(prefetch);
          expect(capped).toBeGreaterThanOrEqual(1);
          // one more per location would exceed the threads, unless the asked prefetch is the limit
          if (capped < prefetch) expect((capped + 1) * locations).toBeGreaterThan(maxRuns);
        }
      }
    }
  });

  it('refuses fewer runs than locations: the worker does not start', () => {
    expect(() => prefetchWithin(16, 3, 2)).toThrow(RunCapacityError);
    expect(() => prefetchWithin(1, 2, 1)).toThrow(/takes 1 run\(s\) at once, fewer than the 2 locations/);
  });

  it('without a cap or without locations the prefetch is what was asked', () => {
    expect(prefetchWithin(4, 3, undefined)).toBe(4);
    expect(prefetchWithin(16, 0, 1)).toBe(16);
  });

  it('a value that is not a positive integer fails closed (never 0, which AMQP reads as unlimited)', () => {
    for (const prefetch of [0, -1, 1.5, Number.NaN, Infinity]) expect(() => prefetchWithin(prefetch, 1, 4)).toThrow(RangeError);
    for (const maxRuns of [0, -1, 1.5, Number.NaN, Infinity]) expect(() => prefetchWithin(16, 1, maxRuns)).toThrow(RangeError);
    for (const locations of [-1, 0.5, Number.NaN]) expect(() => prefetchWithin(16, locations, 4)).toThrow(RangeError);
  });
});

describe('RunConsumer with maxRuns', () => {
  const consumer = (maxRuns: number | undefined, prefetch?: number) =>
    new RunConsumer({
      broker: { onConnect: () => undefined, publish: () => Promise.resolve() },
      locations: ['fra', 'hel', 'msk'],
      runner: inProcessRunner(() => Promise.reject(new Error('unused'))),
      writer: { exists: () => Promise.resolve(false), write: () => Promise.resolve('written' as const) },
      claims: memoryClaims(() => 0),
      logger: silentLogger,
      ...(prefetch === undefined ? {} : { prefetch }),
      ...(maxRuns === undefined ? {} : { maxRuns }),
    });

  it('applies the cap to its prefetch', () => {
    expect(consumer(undefined).prefetch).toBe(DEFAULT_PREFETCH);
    expect(consumer(10).prefetch).toBe(3);
    expect(consumer(100, 4).prefetch).toBe(4);
  });

  it('refuses to be built with fewer runs than locations, or with a prefetch of 0', () => {
    expect(() => consumer(2)).toThrow(RunCapacityError);
    expect(() => consumer(undefined, 0)).toThrow(RangeError);
  });
});
