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
  RELEASE_SQL,
  ROWS_LOCK_SQL,
  STAMP_LOCK_SQL,
  STAMP_SQL,
  STREAK_SQL,
} from './sweep.ts';
import {
  CHECKS_PAGE_SQL,
  CLOUD_PAUSED_ACTION,
  LIVE_ENVS_SQL,
  LOCK_RUNNING_SQL,
  MAX_PAUSE_CHECKS,
  PAUSE_COMPANY_SQL,
  PAUSE_DONE_ACTION,
  PAUSE_PENDING,
  PAUSE_ROWS_SQL,
  PAUSE_SQL,
  PENDING_SQL,
  SUBJECT_COUNT_SQL,
} from './pause.ts';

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
    expect(pass).toEqual({ due: [], pagesReleased: 1, checksPaused: 0 });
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
    expect(result).toEqual({ status: 'looked', look: 'not_found', decision: 'missing', pagesReleased: 0, checksPaused: 0 });
    const rows = audits(calls);
    expect(rows.map((call) => [call.values[2], call.values[3], call.values[4], call.values[6]])).toEqual([[REVERIFY_ACTIONS.missing, 'domain', DOMAIN, 'system']]);
  });

  describe('a release pauses the cloud checks over the limits after its commit (T-353)', () => {
    const SERVICE = '00000000-0000-7000-8000-0000000000e1';
    const ENV = '00000000-0000-7000-8000-0000000000e2';
    const FAST = '00000000-0000-7000-8000-0000000000c1';
    const SLOW = '00000000-0000-7000-8000-0000000000c2';
    const ELSEWHERE = '00000000-0000-7000-8000-0000000000c3';
    const check = (id: string, host: string, interval: number, minute: number): Record<string, unknown> => ({
      id,
      service_id: SERVICE,
      kind: 'tcp',
      config: { host, port: 443 },
      interval_s: interval,
      run_from: ['fra'],
      env_ids: null,
      created_at: new Date(NOW - 86_400_000 + minute * 60_000),
    });
    const CHECKS = [check(FAST, 'db.example.com', 60, 1), check(SLOW, 'api.example.com', 300, 2), check(ELSEWHERE, 'other.example.org', 60, 3)];

    interface World {
      /** The domain row is confirmed (a release clears it). */
      confirmed: boolean;
      /** A revoke waits for its pause (a release marks it, a done entry ends it). */
      pending: boolean;
      /** What SUBJECT_COUNT_SQL answers. */
      subject: number;
      /** PAUSE_SQL fails. */
      failPause: boolean;
    }

    function database(world: World): { app: AppDatabase<unknown>; calls: Call[] } {
      let stamp: Date | null = null;
      const row = (): Record<string, unknown> => ({
        id: DOMAIN,
        domain: 'example.com',
        method: 'dns',
        challenge: 'dozor-verify-0123456789abcdef',
        verified_at: world.confirmed ? CONFIRMED_AT : null,
        last_checked_at: stamp,
      });
      return recording((sql, values) => {
        if (sql === STAMP_SQL) stamp = values[2] instanceof Date ? values[2] : null;
        if (sql === STAMP_LOCK_SQL || sql === ROWS_LOCK_SQL || sql === PAUSE_ROWS_SQL) return [row()];
        // a streak opened four days ago: past the grace of 72 h, the look releases
        if (sql === STREAK_SQL) return [{ action: REVERIFY_ACTIONS.missing, since: new Date(NOW - 4 * 86_400_000).toISOString() }];
        if (sql === RELEASE_SQL) {
          world.confirmed = false;
          return [{ id: DOMAIN }];
        }
        if (sql === AUDIT_SQL) {
          const diff = JSON.parse(String(values[5])) as { after?: Record<string, unknown> };
          if (values[2] === REVERIFY_ACTIONS.released && diff.after?.['checks_pause'] === PAUSE_PENDING) world.pending = true;
          if (values[2] === PAUSE_DONE_ACTION) world.pending = false;
          return [];
        }
        if (sql === PENDING_SQL) return world.pending ? [{ id: DOMAIN, domain: 'example.com', method: 'dns', revoked_at: new Date(NOW) }] : [];
        if (sql === SUBJECT_COUNT_SQL) return [{ n: world.subject }];
        if (sql === LIVE_ENVS_SQL) return [{ id: ENV }];
        if (sql === CHECKS_PAGE_SQL) {
          const after = values[2] instanceof Date ? values[2].getTime() : null;
          return CHECKS.filter((entry) => after === null || (entry['created_at'] as Date).getTime() > after).slice(0, Number(values[4]));
        }
        if (sql === LOCK_RUNNING_SQL) return (values[1] as string[]).map((id) => ({ id }));
        if (sql === PAUSE_SQL) {
          if (world.failPause) throw new Error('lost connection');
          return (values[1] as string[]).map((id) => ({ id }));
        }
        return [];
      });
    }

    const gone = { look: () => Promise.resolve('not_found' as const) };
    const world = (over: Partial<World> = {}): World => ({ confirmed: true, pending: false, subject: CHECKS.length, failPause: false, ...over });

    it('the release commits first (no company lock, no check read), then the pause in its own transaction marks the revoke done', async () => {
      const w = world();
      const { app: db, calls } = database(w);
      await expect(sweepWith({ app: db, probe: gone, clock: () => NOW }).reverify(ORG, DOMAIN)).resolves.toEqual({
        status: 'looked',
        look: 'not_found',
        decision: 'release',
        pagesReleased: 0,
        checksPaused: 1,
      });
      const order = calls.map((call) => call.sql);
      const released = order.indexOf(RELEASE_SQL);
      expect(order.slice(0, released)).not.toContain(PAUSE_COMPANY_SQL);
      expect(order.slice(0, released)).not.toContain(CHECKS_PAGE_SQL);
      // the release entry is the mark of a pending pause
      const entries = audits(calls);
      const release = entries.find((call) => call.values[2] === REVERIFY_ACTIONS.released);
      // with the name and the method of the domain: a pause still pending is found even after the row is deleted
      expect((JSON.parse(String(release?.values[5])) as { after: Record<string, unknown> }).after).toMatchObject({ checks_pause: 'pending', pause_domain: 'example.com', pause_method: 'dns' });
      // the pause: the company NO KEY UPDATE, the domain rows, the pending revokes, the checks, then the check rows
      const at = (sql: string): number => order.indexOf(sql);
      expect(released).toBeLessThan(at(PAUSE_COMPANY_SQL));
      expect(at(PAUSE_COMPANY_SQL)).toBeLessThan(at(PAUSE_ROWS_SQL));
      expect(at(PAUSE_ROWS_SQL)).toBeLessThan(at(PENDING_SQL));
      expect(at(PENDING_SQL)).toBeLessThan(at(CHECKS_PAGE_SQL));
      expect(at(LOCK_RUNNING_SQL)).toBeLessThan(at(PAUSE_SQL));
      expect(calls.find((call) => call.sql === PAUSE_SQL)?.values.slice(0, 3)).toEqual([ORG, [FAST], 'domain_revoked']);
      // only the checks that can be subject to the limits are read: the cloud locations are a parameter of the statement
      expect(calls.find((call) => call.sql === CHECKS_PAGE_SQL)?.values[1]).toEqual(expect.arrayContaining(['fra']));
      const paused = entries.filter((call) => call.values[2] === CLOUD_PAUSED_ACTION);
      expect(paused.map((call) => [call.values[3], call.values[4], call.values[6]])).toEqual([['check', FAST, 'system']]);
      const diff = JSON.parse(String(paused[0]?.values[5])) as { before: unknown; after: Record<string, unknown> };
      expect(diff.before).toEqual({ cloud_paused_reason: null, cloud_paused_at: null });
      expect(diff.after).toMatchObject({ cloud_paused_reason: 'domain_revoked', domain: 'example.com', domain_id: DOMAIN, cause: 'proof_gone' });
      const done = entries.filter((call) => call.values[2] === PAUSE_DONE_ACTION);
      expect(done.map((call) => [call.values[3], call.values[4]])).toEqual([['domain', DOMAIN]]);
      expect((JSON.parse(String(done[0]?.values[5])) as { after: Record<string, unknown> }).after).toMatchObject({ checks_paused: 1 });
      expect(w.pending).toBe(false);
    });

    it('pages of one read the same checks', async () => {
      const { app: db, calls } = database(world());
      await expect(sweepWith({ app: db, probe: gone, clock: () => NOW, checksPage: 1 }).reverify(ORG, DOMAIN)).resolves.toMatchObject({ checksPaused: 1 });
      expect(calls.filter((call) => call.sql === CHECKS_PAGE_SQL)).toHaveLength(4);
      expect(calls.find((call) => call.sql === PAUSE_SQL)?.values[1]).toEqual([FAST]);
    });

    it('a pause that fails never undoes the release; it stays pending and the next pass of the company does it', async () => {
      const w = world({ failPause: true });
      const { app: db, calls } = database(w);
      const errors: string[] = [];
      const logger = { ...silentLogger, error: (event: string) => void errors.push(event) };
      const s = sweepWith({ app: db, probe: gone, clock: () => NOW, logger });
      await expect(s.reverify(ORG, DOMAIN)).resolves.toMatchObject({ decision: 'release', checksPaused: 0 });
      expect(errors).toEqual(['domains.checks_pause_failed']);
      expect(w.confirmed).toBe(false);
      expect(w.pending).toBe(true);
      w.failPause = false;
      calls.length = 0;
      await expect(s.companyPass(ORG, 5)).resolves.toEqual({ due: [], pagesReleased: 0, checksPaused: 1 });
      expect(calls.find((call) => call.sql === PAUSE_SQL)?.values[1]).toEqual([FAST]);
      expect(w.pending).toBe(false);
      // done: the next pass only reads
      calls.length = 0;
      await expect(s.companyPass(ORG, 5)).resolves.toEqual({ due: [], pagesReleased: 0, checksPaused: 0 });
      expect(calls.map((call) => call.sql)).not.toContain(PAUSE_COMPANY_SQL);
    });

    it('more checks that can be subject to the limits than the bound: nothing is read or paused, a warning, the revoke stays pending', async () => {
      const w = world({ subject: MAX_PAUSE_CHECKS + 1 });
      const { app: db, calls } = database(w);
      const warnings: string[] = [];
      const logger = { ...silentLogger, warn: (event: string) => void warnings.push(event) };
      await expect(sweepWith({ app: db, probe: gone, clock: () => NOW, logger }).reverify(ORG, DOMAIN)).resolves.toMatchObject({ decision: 'release', checksPaused: 0 });
      expect(warnings).toEqual(['domains.checks_pause_too_many']);
      expect(calls.find((call) => call.sql === SUBJECT_COUNT_SQL)?.values[2]).toBe(MAX_PAUSE_CHECKS + 1);
      expect(calls.map((call) => call.sql)).not.toContain(CHECKS_PAGE_SQL);
      expect(w.pending).toBe(true);
    });

    it('a look that keeps the confirmation takes no company lock and pauses nothing', async () => {
      const { app: db, calls } = database(world());
      const found = { look: () => Promise.resolve('verified' as const) };
      await expect(sweepWith({ app: db, probe: found, clock: () => NOW }).reverify(ORG, DOMAIN)).resolves.toMatchObject({ look: 'verified', checksPaused: 0 });
      expect(calls.map((call) => call.sql)).not.toContain(PAUSE_COMPANY_SQL);
      expect(calls.map((call) => call.sql)).not.toContain(CHECKS_PAGE_SQL);
    });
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
