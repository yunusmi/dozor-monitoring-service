import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../logger.ts';
import { Janitor, type JanitorDatabases, type JanitorOptions } from './janitor.ts';
import { ANSWERED_JANITOR_PARAMS, DAY_MS, type JanitorParams } from './params.ts';
import {
  ARCHIVED_ENVS_SQL,
  CLOCK_SQL,
  COMPANIES_SQL,
  LIFECYCLE_RULES_SQL,
  LOCK_ARCHIVED_ENV_SQL,
  ORPHANS_SQL,
  OVER_AGE_SQL,
  PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL,
  PRUNE_ACK_TOKENS_SQL,
  PRUNE_HEARTBEAT_RUNS_SQL,
  PRUNE_IDEMPOTENCY_KEYS_SQL,
  PRUNE_INVITES_SQL,
  PRUNE_ROUNDS_SQL,
  PURGE_SECRET_VALUES_SQL,
} from './statements.ts';

const NOW = Date.UTC(2026, 11, 5, 12);
const ORG1 = '01900000-0000-7000-8000-0000000000a1';
const ORG2 = '01900000-0000-7000-8000-0000000000a2';
const ENV = '01900000-0000-7000-8000-0000000000e1';
const PARAMS: JanitorParams = { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 14 * DAY_MS };

interface Call {
  readonly scope: string;
  readonly sql: string;
  readonly values: readonly unknown[];
}
type Answer = (call: Call) => Row[];

function fake(answer: Answer): { db: JanitorDatabases; calls: Call[] } {
  const calls: Call[] = [];
  const run = <T>(scope: string, fn: (query: (sql: string, values?: readonly unknown[]) => Promise<Row[]>) => Promise<T>): Promise<T> =>
    fn((sql, values = []) => {
      const call = { scope, sql, values };
      calls.push(call);
      try {
        return Promise.resolve(answer(call));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('fake'));
      }
    });
  return { calls, db: { system: (fn) => run('system', fn), tenant: (orgId, fn) => run(orgId, fn) } };
}

/** Clock, the given companies and environments; every other statement deletes nothing. */
const base =
  (companies: readonly string[], envs: readonly Row[] = []): Answer =>
  (call) => {
    if (call.sql === CLOCK_SQL) return [{ now_at: new Date(NOW) }];
    if (call.sql === COMPANIES_SQL) return companies.map((id) => ({ id }));
    if (call.sql === ARCHIVED_ENVS_SQL) return [...envs];
    return [];
  };

interface Logged {
  readonly level: string;
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>> | undefined;
}
function logger(): Logger & { lines: Logged[] } {
  const lines: Logged[] = [];
  return {
    lines,
    info: (event, fields) => lines.push({ level: 'info', event, fields }),
    warn: (event, fields) => lines.push({ level: 'warn', event, fields }),
    error: (event, _error, fields) => lines.push({ level: 'error', event, fields }),
  };
}

const janitor = (db: JanitorDatabases, over: Partial<JanitorOptions> = {}): Janitor =>
  new Janitor({ db, logger: logger(), params: PARAMS, ...over });
const callsOf = (calls: readonly Call[], sql: string): Call[] => calls.filter((c) => c.sql === sql);

describe('Janitor', () => {
  it('refuses to start without the open heartbeat window or with a malformed option', () => {
    const { db } = fake(base([]));
    const missing = { ...ANSWERED_JANITOR_PARAMS } as unknown as JanitorParams;
    expect(() => janitor(db, { params: missing })).toThrow(/heartbeatRunsRetentionMs/);
    for (const over of [{ rowsPerStatement: 0 }, { rowsPerStatement: 5001 }, { stepsPerTask: 1.5 }, { companiesPerTick: Number.NaN }, { tickMs: -1 }]) {
      expect(() => janitor(db, over)).toThrow(RangeError);
    }
  });

  it('takes every cutoff from the clock of the database and runs each task in the scope of the company', async () => {
    const f = fake(base([ORG1], [{ org_id: ORG1, id: ENV }]));
    const report = await janitor(f.db).tick();
    expect(report).toMatchObject({ companies: 1, environments: 1, failed: 0 });
    // the clock once per tick for the cutoffs, and in the orphans and the age steps for their closing time
    expect(callsOf(f.calls, CLOCK_SQL).map((c) => c.scope)).toEqual(['system', ORG1, ORG1]);
    // the lifecycle rules of the company once per tick, for both steps; nothing stored: the janitor's 7 days, no age limit (no age statement)
    expect(callsOf(f.calls, LIFECYCLE_RULES_SQL).map((c) => c.values)).toEqual([[ORG1, 1001]]);
    expect(callsOf(f.calls, OVER_AGE_SQL)).toHaveLength(0);
    expect(callsOf(f.calls, COMPANIES_SQL)[0]?.values).toEqual([null, 100]);
    expect(callsOf(f.calls, ORPHANS_SQL)[0]).toEqual({ scope: ORG1, sql: ORPHANS_SQL, values: [ORG1, new Date(NOW - 7 * DAY_MS), 500, [], []] });
    expect(callsOf(f.calls, PRUNE_ROUNDS_SQL)[0]).toEqual({ scope: ORG1, sql: PRUNE_ROUNDS_SQL, values: [ORG1, new Date(NOW - 30 * DAY_MS), 60, 500] });
    expect(callsOf(f.calls, PRUNE_HEARTBEAT_RUNS_SQL)[0]?.values).toEqual([ORG1, new Date(NOW - 14 * DAY_MS), 500]);
    expect(callsOf(f.calls, PRUNE_ACK_TOKENS_SQL)[0]?.values).toEqual([ORG1, new Date(NOW - 90 * DAY_MS), 500]);
    expect(callsOf(f.calls, PRUNE_INVITES_SQL)[0]?.values).toEqual([ORG1, new Date(NOW - 90 * DAY_MS), 500]);
    expect(callsOf(f.calls, ARCHIVED_ENVS_SQL)[0]?.values).toEqual([new Date(NOW - 31 * DAY_MS), null, null, 100]);
    expect(callsOf(f.calls, LOCK_ARCHIVED_ENV_SQL)[0]).toEqual({ scope: ORG1, sql: LOCK_ARCHIVED_ENV_SQL, values: [ORG1, ENV, new Date(NOW - 31 * DAY_MS)] });
    // not archived long enough any more (or held by a restore): nothing is deleted
    expect(callsOf(f.calls, PURGE_SECRET_VALUES_SQL)).toHaveLength(0);
    // the idempotency keys as dozor_system, an hour past their expiry by the clock of the database, after everything else (T-358)
    const keysCutoff = new Date(NOW - 3_600_000);
    expect(callsOf(f.calls, PRUNE_IDEMPOTENCY_KEYS_SQL)).toEqual([{ scope: 'system', sql: PRUNE_IDEMPOTENCY_KEYS_SQL, values: [keysCutoff, 500] }]);
    expect(callsOf(f.calls, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL)).toEqual([
      { scope: 'system', sql: PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL, values: [keysCutoff, 500] },
    ]);
    expect(f.calls.slice(-2).map((c) => c.sql)).toEqual([PRUNE_IDEMPOTENCY_KEYS_SQL, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL]);
    // nothing touches the audit log except the read of its times by the orphan statement
    expect(f.calls.filter((c) => /audit_log/.test(c.sql)).map((c) => c.sql)).toEqual([ORPHANS_SQL]);
  });

  it('repeats a step while it comes back full, at most stepsPerTask times, and stops at the first short one', async () => {
    const full = [{ deleted: 1 }, { deleted: 1 }];
    let acks = 0;
    const f = fake((call) => {
      if (call.sql === PRUNE_ROUNDS_SQL) return full;
      if (call.sql === PRUNE_ACK_TOKENS_SQL) return (acks += 1) === 1 ? full : [{ deleted: 1 }];
      return base([ORG1])(call);
    });
    // a clock past the budget: rounds stop at stepsPerTask like the other tasks
    let now = 0;
    const report = await janitor(f.db, { rowsPerStatement: 2, stepsPerTask: 3, budgetMs: 10, clock: () => (now += 100) }).tick();
    expect(callsOf(f.calls, PRUNE_ROUNDS_SQL)).toHaveLength(3);
    expect(callsOf(f.calls, PRUNE_ACK_TOKENS_SQL)).toHaveLength(2);
    expect(callsOf(f.calls, PRUNE_INVITES_SQL)).toHaveLength(1);
    expect(report).toMatchObject({ rounds: 6, ackTokens: 3, invites: 0, failed: 0 });
  });

  describe('idempotency keys (T-358)', () => {
    it('repeats each delete while it comes back full, at most stepsPerTask times, and counts what was deleted', async () => {
      let accounts = 0;
      const f = fake((call) => {
        if (call.sql === PRUNE_IDEMPOTENCY_KEYS_SQL) return [{ deleted: 1 }, { deleted: 1 }];
        if (call.sql === PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL) return (accounts += 1) === 1 ? [{ deleted: 1 }, { deleted: 1 }] : [{ deleted: 1 }];
        return base([ORG1])(call);
      });
      const report = await janitor(f.db, { rowsPerStatement: 2, stepsPerTask: 3 }).tick();
      expect(callsOf(f.calls, PRUNE_IDEMPOTENCY_KEYS_SQL)).toHaveLength(3);
      expect(callsOf(f.calls, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL)).toHaveLength(2);
      expect(new Set(f.calls.filter((c) => /idempotency/.test(c.sql)).map((c) => c.scope))).toEqual(new Set(['system']));
      expect(report).toMatchObject({ idempotencyKeys: 6, accountIdempotencyKeys: 3, failed: 0 });
    });

    it('takes the margin from the parameters, never the expiry itself', async () => {
      const f = fake(base([]));
      await janitor(f.db, { params: { ...PARAMS, idempotencyKeysGraceMs: 60_000 } }).tick();
      expect(callsOf(f.calls, PRUNE_IDEMPOTENCY_KEYS_SQL)[0]?.values).toEqual([new Date(NOW - 60_000), 500]);
      expect(() => janitor(f.db, { params: { ...PARAMS, idempotencyKeysGraceMs: 0 } })).toThrow(/idempotencyKeysGraceMs/);
    });

    it('logs and counts a failing delete; the other table still runs and nothing is counted for the failed one', async () => {
      const log = logger();
      const f = fake((call) => {
        if (call.sql === PRUNE_IDEMPOTENCY_KEYS_SQL) throw new Error('42501');
        if (call.sql === PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL) return [{ deleted: 1 }];
        return base([])(call);
      });
      const report = await new Janitor({ db: f.db, logger: log, params: PARAMS }).tick();
      expect(report).toMatchObject({ idempotencyKeys: 0, accountIdempotencyKeys: 1, failed: 1 });
      expect(callsOf(f.calls, PRUNE_IDEMPOTENCY_KEYS_SQL)).toHaveLength(1);
      expect(log.lines.filter((l) => l.level === 'error')).toEqual([
        { level: 'error', event: 'janitor.step_failed', fields: { task: 'idempotency_keys' } },
      ]);
    });

    it('a stop asked for during a delete starts no further one', async () => {
      const held: { j: Janitor | null } = { j: null };
      const f = fake((call) => {
        if (call.sql === PRUNE_IDEMPOTENCY_KEYS_SQL) {
          void held.j?.stop();
          return [{ deleted: 1 }, { deleted: 1 }];
        }
        return base([])(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 2, tickMs: 1_000_000 });
      held.j = j;
      expect(await j.tick()).toMatchObject({ idempotencyKeys: 2 });
      expect(callsOf(f.calls, PRUNE_IDEMPOTENCY_KEYS_SQL)).toHaveLength(1);
      expect(callsOf(f.calls, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL)).toHaveLength(0);
    });
  });

  it('purges an archived environment step by step and counts its secret values', async () => {
    let purged = 0;
    const f = fake((call) => {
      if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: ENV }];
      if (call.sql === PURGE_SECRET_VALUES_SQL) return (purged += 1) === 1 ? [{ deleted: 1 }, { deleted: 1 }] : [];
      return base([], [{ org_id: ORG2, id: ENV }])(call);
    });
    expect(await janitor(f.db, { rowsPerStatement: 2 }).tick()).toMatchObject({ environments: 1, secretValues: 2, failed: 0 });
    expect(callsOf(f.calls, PURGE_SECRET_VALUES_SQL).map((c) => c.scope)).toEqual([ORG2, ORG2]);
  });

  it('logs and counts a failing step; the other tasks and companies go on, and nothing is counted for it', async () => {
    const log = logger();
    const f = fake((call) => {
      if (call.sql === PRUNE_ROUNDS_SQL && call.scope === ORG1) throw new Error('deadlock');
      if (call.sql === PRUNE_HEARTBEAT_RUNS_SQL) return [{ deleted: 1 }];
      return base([ORG1, ORG2])(call);
    });
    const report = await new Janitor({ db: f.db, logger: log, params: PARAMS }).tick();
    expect(report).toMatchObject({ companies: 2, failed: 1, rounds: 0, heartbeatRuns: 2 });
    expect(callsOf(f.calls, PRUNE_INVITES_SQL).map((c) => c.scope)).toEqual([ORG1, ORG2]);
    expect(log.lines.filter((l) => l.level === 'error')).toEqual([
      { level: 'error', event: 'janitor.step_failed', fields: { orgId: ORG1, task: 'rounds' } },
    ]);
  });

  it('carries a cursor over the companies and starts again after a short page', async () => {
    let page = 0;
    const f = fake((call) => {
      if (call.sql === COMPANIES_SQL) return (page += 1) === 1 ? [{ id: ORG1 }, { id: ORG2 }] : [{ id: ORG1 }];
      return base([])(call);
    });
    const j = janitor(f.db, { companiesPerTick: 2 });
    // a full page is followed by the next one within the budget; the short one ends the pass and the next tick starts again
    expect((await j.tick()).companies).toBe(3);
    expect(callsOf(f.calls, COMPANIES_SQL).map((c) => c.values[0])).toEqual([null, ORG2]);
    await j.tick();
    expect(callsOf(f.calls, COMPANIES_SQL).map((c) => c.values[0])).toEqual([null, ORG2, null]);
  });

  describe('time budget (T-260, T-058 review m2)', () => {
    const ORGS = Array.from({ length: 7 }, (_, i) => `01900000-0000-7000-8000-0000000000b${i}`);
    /** Companies ORGS after the cursor, `page` at a time; every company step advances the clock by `stepMs`. */
    function world(page: number, stepMs: number, rounds: (orgId: string) => Row[] = () => []) {
      let now = 0;
      const f = fake((call) => {
        if (call.scope !== 'system') now += stepMs;
        if (call.sql === COMPANIES_SQL) {
          const cursor = call.values[0];
          const after = typeof cursor === 'string' ? cursor : '';
          return ORGS.filter((id) => id > after).slice(0, page).map((id) => ({ id }));
        }
        if (call.sql === PRUNE_ROUNDS_SQL) return rounds(call.scope);
        return base([])(call);
      });
      const visited = (): string[] => [...new Set(f.calls.filter((c) => c.sql === PRUNE_INVITES_SQL).map((c) => c.scope))];
      return { f, clock: () => now, visited };
    }

    it('a spent budget ends the tick after the company in hand; the next tick goes on after it, over page boundaries', async () => {
      // each company takes 8 statements of 10 ms (orphans: clock, rules, candidates; age: clock; four prunes): 80 ms; a budget of
      // 200 ms visits 3 companies (the third starts at 160 ms)
      const w = world(2, 10);
      const j = janitor(w.f.db, { companiesPerTick: 2, budgetMs: 200, clock: w.clock });
      expect((await j.tick()).companies).toBe(3);
      expect(w.visited()).toEqual(ORGS.slice(0, 3));
      expect((await j.tick()).companies).toBe(3);
      expect(w.visited()).toEqual(ORGS.slice(0, 6));
      // the last company, then a short page: the pass ends, the next tick starts again at the beginning
      expect((await j.tick()).companies).toBe(1);
      expect(w.visited()).toEqual(ORGS);
      const before = callsOf(w.f.calls, COMPANIES_SQL).length;
      await j.tick();
      expect(callsOf(w.f.calls, COMPANIES_SQL)[before]?.values[0]).toBeNull();
    });

    it('a budget smaller than one company still visits one company per tick', async () => {
      const w = world(100, 1_000);
      const j = janitor(w.f.db, { budgetMs: 1, clock: w.clock });
      for (let i = 0; i < 3; i += 1) expect((await j.tick()).companies).toBe(1);
      expect(w.visited()).toEqual(ORGS.slice(0, 3));
    });

    it('rounds go on past stepsPerTask while they come back full and the budget lasts, then stop', async () => {
      const full = [{ deleted: 1 }, { deleted: 1 }];
      const w = world(100, 1, (orgId) => (orgId === ORGS[0] ? full : []));
      const report = await janitor(w.f.db, { rowsPerStatement: 2, stepsPerTask: 3, budgetMs: 40, clock: w.clock }).tick();
      const steps = callsOf(w.f.calls, PRUNE_ROUNDS_SQL).filter((c) => c.scope === ORGS[0]).length;
      // the orphans step and every rounds step take 1 ms each: about 40 steps fit, far more than 3
      expect(steps).toBeGreaterThan(30);
      expect(steps).toBeLessThan(45);
      expect(report.rounds).toBe(2 * steps);
      // the other tasks of the company still run once each (their own stepsPerTask), and the tick ends with this company
      expect(callsOf(w.f.calls, PRUNE_HEARTBEAT_RUNS_SQL).map((c) => c.scope)).toEqual([ORGS[0]]);
      expect(report.companies).toBe(1);
    });

    it('a frozen clock never lets rounds run unbounded: at most 1000 steps per company', async () => {
      const w = world(1, 0, () => [{ deleted: 1 }]);
      await janitor(w.f.db, { rowsPerStatement: 1, budgetMs: 1, clock: () => 0, companiesPerTick: 1 }).tick();
      const perCompany = new Map<string, number>();
      for (const call of callsOf(w.f.calls, PRUNE_ROUNDS_SQL)) perCompany.set(call.scope, (perCompany.get(call.scope) ?? 0) + 1);
      expect([...perCompany.values()]).toEqual(ORGS.map(() => 1_000));
    });

    it('a stop keeps the cursor at the last company visited and lists no archived environments', async () => {
      const held: { j: Janitor | null; stopping: Promise<void> | null } = { j: null, stopping: null };
      const w = world(100, 0);
      const db: JanitorDatabases = {
        system: (fn) => w.f.db.system(fn),
        tenant: async (orgId, fn) => {
          if (orgId === ORGS[1] && held.stopping === null) held.stopping = held.j?.stop() ?? null;
          return w.f.db.tenant(orgId, fn);
        },
      };
      const j = janitor(db, { tickMs: 1_000_000 });
      held.j = j;
      const first = await j.tick();
      expect(held.stopping).not.toBeNull();
      await held.stopping;
      // the step in flight finished; the rest of ORGS[1] and every later company wait
      expect(first.companies).toBe(2);
      expect(callsOf(w.f.calls, ARCHIVED_ENVS_SQL)).toHaveLength(0);
      expect(w.f.calls.filter((c) => /idempotency/.test(c.sql))).toHaveLength(0);
      j.start();
      await new Promise((resolve) => setImmediate(resolve));
      await j.stop();
      // the restarted janitor lists after ORGS[1], the last company visited, not after the page
      expect(callsOf(w.f.calls, COMPANIES_SQL).map((c) => c.values[0])).toEqual([null, ORGS[1]]);
    });
  });

  it('carries a cursor over the archived environments by (company, id)', async () => {
    const f = fake(base([], [{ org_id: ORG1, id: ENV }]));
    const j = janitor(f.db, { environmentsPerTick: 1 });
    await j.tick();
    await j.tick();
    expect(callsOf(f.calls, ARCHIVED_ENVS_SQL).map((c) => c.values.slice(1, 3))).toEqual([
      [null, null],
      [ORG1, ENV],
    ]);
  });

  it('fails the tick on a clock or a company id it cannot read, before deleting anything', async () => {
    for (const broken of [
      (call: Call) => (call.sql === CLOCK_SQL ? [] : base([ORG1])(call)),
      (call: Call) => (call.sql === CLOCK_SQL ? [{ now_at: 'today' }] : base([ORG1])(call)),
      (call: Call) => (call.sql === COMPANIES_SQL ? [{ id: 'not-a-uuid' }] : base([])(call)),
    ]) {
      const f = fake(broken);
      await expect(janitor(f.db).tick()).rejects.toThrow();
      expect(f.calls.some((c) => c.scope !== 'system' || /idempotency/.test(c.sql))).toBe(false);
    }
  });

  it('stop() waits for the running tick and no further step starts', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const db: JanitorDatabases = {
      system: async (fn) => fn((sql) => Promise.resolve(base([ORG1, ORG2])({ scope: 'system', sql, values: [] }))),
      tenant: async (orgId, fn) => {
        calls.push(orgId);
        await gate;
        return fn(() => Promise.resolve([]));
      },
    };
    const j = janitor(db, { tickMs: 1_000_000 });
    j.start();
    await new Promise((resolve) => setImmediate(resolve));
    const stopped = j.stop();
    release();
    await stopped;
    // the step in flight finishes; the rest of the company and the second company are left for later
    expect(calls).toEqual([ORG1]);
  });
});
