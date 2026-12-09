import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logger.ts';
import { ReverifySweep, type ReverifySweepOptions } from './sweep.ts';

// The databases are never reached: the company list (the `companies` seam) is empty or blocked by the test.
const system = { system: () => Promise.reject(new Error('not in this test')) } as unknown as SystemDatabase<unknown>;
const app = { tenant: () => Promise.reject(new Error('not in this test')) } as unknown as AppDatabase<unknown>;
const probe = { look: () => Promise.resolve('unreachable' as const) };

const sweepWith = (overrides: Partial<ReverifySweepOptions>): ReverifySweep => new ReverifySweep({ system, app, logger: silentLogger, probe, firstTickMs: 0, ...overrides });

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('ReverifySweep start and stop', () => {
  it('a start before an earlier stop has finished never runs two ticks at once, and the old loop does not come back', async () => {
    let active = 0;
    let most = 0;
    let ticks = 0;
    let release = (): void => undefined;
    const first = new Promise<void>((resolve) => (release = resolve));
    const s = sweepWith({
      tickMs: 1,
      companies: async () => {
        active += 1;
        most = Math.max(most, active);
        ticks += 1;
        if (ticks === 1) await first;
        else await turn();
        active -= 1;
        return [];
      },
    });
    s.start();
    await turn();
    expect(ticks).toBe(1);
    const stopping = s.stop();
    s.start();
    await turn();
    // The new start waits for the tick in flight.
    expect(ticks).toBe(1);
    release();
    await stopping;
    for (let i = 0; i < 30; i += 1) await turn();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await s.stop();
    expect(ticks).toBeGreaterThan(2);
    expect(most).toBe(1);
    // Stopped: no tick after the stop.
    const after = ticks;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticks).toBe(after);
  });

  it('stop() cancels the statement in flight through the scope signal, waits for the tick, and logs no failure for it', async () => {
    const errors: string[] = [];
    const log = { ...silentLogger, error: (event: string) => void errors.push(event) };
    const signals: AbortSignal[] = [];
    let entered = (): void => undefined;
    const inFlight = new Promise<void>((resolve) => (entered = resolve));
    const hanging = {
      tenant: (_orgId: string, options: { signal?: AbortSignal }) => {
        const signal = options.signal;
        if (signal === undefined) return Promise.reject(new Error('no signal given'));
        signals.push(signal);
        entered();
        // The statement ends only when it is cancelled, as the database client does (DbError cancelled).
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      },
    } as unknown as AppDatabase<unknown>;
    let ticks = 0;
    const s = sweepWith({
      app: hanging,
      logger: log,
      tickMs: 1,
      companies: () => Promise.resolve((ticks += 1, ['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'])),
    });
    s.start();
    await inFlight;
    await s.stop();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(errors).toEqual([]);
    // The cursor stays before the company that was cancelled; no tick after the stop.
    expect(s.cursor).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticks).toBe(1);
  });

  it('a second start while running does nothing', async () => {
    let ticks = 0;
    const s = sweepWith({ tickMs: 60_000, companies: () => Promise.resolve((ticks += 1, [])) });
    s.start();
    s.start();
    await turn();
    await s.stop();
    expect(ticks).toBe(1);
  });

  it('refuses bounds that are not positive integers', () => {
    expect(() => sweepWith({ firstTickMs: -1 })).toThrow(RangeError);
    for (const key of ['tickMs', 'companiesPerTick', 'looksPerTick', 'looksPerCompany', 'scopeTimeoutMs'] as const) {
      for (const value of [0, -1, 1.5, Number.NaN]) expect(() => sweepWith({ [key]: value })).toThrow(RangeError);
    }
    expect(() => sweepWith({ params: { intervalMs: 1, graceMs: 0 } })).toThrow(RangeError);
  });
});

describe('ReverifySweep first tick', () => {
  it('by default the first tick comes one tick after the start, and a stop before it means no tick at all', async () => {
    vi.useFakeTimers();
    try {
      let ticks = 0;
      const companies = (): Promise<readonly string[]> => Promise.resolve((ticks += 1, []));
      const s = new ReverifySweep({ system, app, logger: silentLogger, probe, tickMs: 1_000, companies });
      s.start();
      await vi.advanceTimersByTimeAsync(999);
      expect(ticks).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(ticks).toBe(1);
      await s.stop();
      const early = new ReverifySweep({ system, app, logger: silentLogger, probe, tickMs: 1_000, companies });
      early.start();
      await early.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ticks).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
