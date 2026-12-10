import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logger.ts';
import { REVERIFY_ACTIONS } from './decide.ts';
import {
  AUDIT_SOURCE,
  AUDIT_SQL,
  CONFIRMED_PAGES_SQL,
  LOCK_PAGES_SQL,
  PAGE_RELEASED_ACTION,
  ReverifySweep,
  type ReverifySweepOptions,
  ROWS_LOCK_SQL,
  STAMP_LOCK_SQL,
  STAMP_SQL,
} from './sweep.ts';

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

describe('ReverifySweep audit rows', () => {
  const ORG = '00000000-0000-7000-8000-000000000001';
  const PAGE = '00000000-0000-7000-8000-0000000000a1';
  const DOMAIN = '00000000-0000-7000-8000-0000000000d1';
  const CONFIRMED_AT = new Date('2026-12-01T00:00:00.000Z');
  const NOW = Date.parse('2026-12-10T12:00:00.000Z');

  interface Call {
    readonly sql: string;
    readonly values: readonly unknown[];
  }

  /** A tenant database whose statements answer through `answer`; every statement is recorded. */
  const recording = (answer: (sql: string, values: readonly unknown[]) => unknown[]): { app: AppDatabase<unknown>; calls: Call[] } => {
    const calls: Call[] = [];
    const query = (sql: string, values: readonly unknown[] = []): Promise<unknown[]> => {
      calls.push({ sql, values });
      return Promise.resolve(answer(sql, values));
    };
    const tenant = (orgId: string, _options: unknown, fn: (scope: { orgId: string; query: typeof query }) => Promise<unknown>): Promise<unknown> => fn({ orgId, query });
    return { app: { tenant } as unknown as AppDatabase<unknown>, calls };
  };

  const audits = (calls: readonly Call[]): Call[] => calls.filter((call) => call.sql === AUDIT_SQL);

  it('a page claim no confirmed domain covers is released with an audit row of actor system and source system', async () => {
    const page = { id: PAGE, custom_domain: 'status.example.com', domain_verified_at: CONFIRMED_AT };
    const { app: db, calls } = recording((sql) => (sql === CONFIRMED_PAGES_SQL || sql === LOCK_PAGES_SQL ? [page] : []));
    const pass = await sweepWith({ app: db, clock: () => NOW }).companyPass(ORG, 5);
    expect(pass).toEqual({ due: [], pagesReleased: 1 });
    const rows = audits(calls);
    expect(rows).toHaveLength(1);
    // The literal, not the constant: a source other than `system` (a job of the worker, migration 0003-99) fails here.
    expect(AUDIT_SOURCE).toBe('system');
    expect(rows[0]?.values[0]).toBe(ORG);
    expect(rows[0]?.values[2]).toBe(PAGE_RELEASED_ACTION);
    expect(rows[0]?.values[4]).toBe(PAGE);
    expect(rows[0]?.values[6]).toBe('system');
    expect(rows[0]?.values).toHaveLength(7);
    expect(AUDIT_SQL).toMatch(/VALUES \(\$1, \$2, 'system', NULL, \$3, \$4, \$5, NULL, \$6::jsonb, \$7\)/);
  });

  it('a look that finds the proof gone writes domains.reverify.missing with source system', async () => {
    let stamp: Date | null = null;
    const row = (): Record<string, unknown> => ({
      id: DOMAIN,
      domain: 'example.com',
      method: 'dns',
      challenge: 'dozor-verify-0123456789abcdef',
      verified_at: CONFIRMED_AT,
      last_checked_at: stamp,
    });
    const { app: db, calls } = recording((sql, values) => {
      if (sql === STAMP_SQL) stamp = values[2] instanceof Date ? values[2] : null;
      return sql === STAMP_LOCK_SQL || sql === ROWS_LOCK_SQL ? [row()] : [];
    });
    const gone = { look: () => Promise.resolve('not_found' as const) };
    const result = await sweepWith({ app: db, probe: gone, clock: () => NOW }).reverify(ORG, DOMAIN);
    expect(result).toEqual({ status: 'looked', look: 'not_found', decision: 'missing', pagesReleased: 0 });
    const rows = audits(calls);
    expect(rows.map((call) => [call.values[2], call.values[3], call.values[4], call.values[6]])).toEqual([[REVERIFY_ACTIONS.missing, 'domain', DOMAIN, 'system']]);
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
