import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../logger.ts';
import { Janitor, type JanitorDatabases, type JanitorOptions, MAX_PURGED_ENVS } from './janitor.ts';
import { ANSWERED_JANITOR_PARAMS, DAY_MS, type JanitorParams } from './params.ts';
import {
  ACCOUNT_TOKEN_TABLES,
  ARCHIVED_ENV_VALUES_LEFT_SQL,
  ARCHIVED_ENVS_SQL,
  AUDIT_CLOSINGS_SQL,
  AUDIT_PURGE_SQL,
  CLOCK_SQL,
  COMPANIES_SQL,
  LIFECYCLE_RULES_SQL,
  LOCK_ARCHIVED_ENV_SQL,
  ORPHANS_SQL,
  OVER_AGE_SQL,
  PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL,
  PRUNE_ACCOUNT_TOKENS_SQL,
  PRUNE_ACK_TOKENS_SQL,
  PRUNE_AUDIT_LOG_SQL,
  PRUNE_HEARTBEAT_RUNS_SQL,
  PRUNE_IDEMPOTENCY_KEYS_SQL,
  PRUNE_INVITES_SQL,
  PRUNE_ROUNDS_SQL,
  PURGE_DEPLOYS_SQL,
  PURGE_SECRET_VALUES_SQL,
} from './statements.ts';

const NOW = Date.UTC(2026, 11, 5, 12);
const ORG1 = '01900000-0000-7000-8000-0000000000a1';
const ORG2 = '01900000-0000-7000-8000-0000000000a2';
const ENV = '01900000-0000-7000-8000-0000000000e1';
const ENV2 = '01900000-0000-7000-8000-0000000000e2';
/** When the environments of the fixtures were archived: long enough for the purge. */
const ARCHIVED = new Date(NOW - 40 * DAY_MS);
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

/** The delete of deleteExpiredSignups (T-461): one statement that answers the count it deleted, never rows. */
const isSignupsDelete = (sql: string): boolean => /DELETE FROM org_signups/.test(sql);

/** Clock, the given companies and environments, the audit rows written as asked; every other statement deletes nothing. */
const base =
  (companies: readonly string[], envs: readonly Row[] = []): Answer =>
  (call) => {
    if (call.sql === CLOCK_SQL) return [{ now_at: new Date(NOW) }];
    if (isSignupsDelete(call.sql)) return [{ n: 0 }];
    if (call.sql === COMPANIES_SQL) return companies.map((id) => ({ id }));
    if (call.sql === ARCHIVED_ENVS_SQL) return [...envs];
    if (call.sql === AUDIT_PURGE_SQL) return [{ id: call.values[1] }];
    if (call.sql === AUDIT_CLOSINGS_SQL) return (JSON.parse(String(call.values[1])) as unknown[]).map(() => ({ id: 'audit' }));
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
    const f = fake(base([ORG1], [{ org_id: ORG1, id: ENV, archived_at: ARCHIVED }]));
    const report = await janitor(f.db).tick();
    expect(report).toMatchObject({ companies: 1, environments: 1, failed: 0 });
    // the clock once per tick for the cutoffs, and in the orphans and the age steps for their closing time
    expect(callsOf(f.calls, CLOCK_SQL).map((c) => c.scope)).toEqual(['system', ORG1, ORG1]);
    // the lifecycle rules of the company once per tick, for both steps; nothing stored: the janitor's 7 days, no age limit (no age statement)
    expect(callsOf(f.calls, LIFECYCLE_RULES_SQL).map((c) => c.values)).toEqual([[ORG1, 1001]]);
    expect(callsOf(f.calls, OVER_AGE_SQL)).toHaveLength(0);
    expect(callsOf(f.calls, COMPANIES_SQL)[0]?.values).toEqual([null, 100]);
    expect(callsOf(f.calls, ORPHANS_SQL)[0]).toEqual({ scope: ORG1, sql: ORPHANS_SQL, values: [ORG1, new Date(NOW - 7 * DAY_MS), 500, [], [], null] });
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
    // T-329: then the account tokens as dozor_system, 90 days after they ended, refresh tokens before sessions; T-461: the sign-up
    // addresses as dozor_system are the last step (no outbox step, Q-141)
    const tokens = ACCOUNT_TOKEN_TABLES.map((t) => PRUNE_ACCOUNT_TOKENS_SQL[t.task]);
    expect(f.calls.slice(-8, -1).map((c) => c.sql)).toEqual([PRUNE_IDEMPOTENCY_KEYS_SQL, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL, ...tokens]);
    const last = f.calls.at(-1);
    expect(last !== undefined && isSignupsDelete(last.sql)).toBe(true);
    expect(last).toMatchObject({ scope: 'system', values: [90, 500] });
    for (const sql of tokens) expect(callsOf(f.calls, sql)).toEqual([{ scope: 'system', sql, values: [new Date(NOW - 90 * DAY_MS), 500] }]);
    // the audit log: read by the orphan statement, and pruned per company as dozor_system after its other tasks, 365 days back
    expect(f.calls.filter((c) => /audit_log/.test(c.sql)).map((c) => c.sql)).toEqual([ORPHANS_SQL, PRUNE_AUDIT_LOG_SQL]);
    expect(callsOf(f.calls, PRUNE_AUDIT_LOG_SQL)).toEqual([{ scope: 'system', sql: PRUNE_AUDIT_LOG_SQL, values: [ORG1, new Date(NOW - 365 * DAY_MS), 500] }]);
    const indexOf = (sql: string): number => f.calls.findIndex((c) => c.sql === sql);
    expect(indexOf(PRUNE_AUDIT_LOG_SQL)).toBe(indexOf(PRUNE_INVITES_SQL) + 1);
    expect(indexOf(PRUNE_AUDIT_LOG_SQL)).toBeLessThan(indexOf(ARCHIVED_ENVS_SQL));
    // the archived environment's deploys are asked for only when it is found under its lock (here it is not)
    expect(callsOf(f.calls, PURGE_DEPLOYS_SQL)).toHaveLength(0);
  });

  describe('retention of T-329', () => {
    it('never deletes from the outbox (Q-141: finished rows are kept forever) and has no outbox window to warn about', async () => {
      const log = logger();
      const f = fake(base([ORG1]));
      const report = await new Janitor({ db: f.db, logger: log, params: PARAMS }).tick();
      expect(report).toMatchObject({ failed: 0 });
      expect(report).not.toHaveProperty('outbox');
      expect(f.calls.some((c) => /DELETE FROM outbox/.test(c.sql))).toBe(false);
      expect(log.lines.filter((l) => /outbox/.test(l.event))).toEqual([]);
    });

    it('counts the account tokens of every table; a failing table is logged and the next one still runs', async () => {
      const log = logger();
      const failing = PRUNE_ACCOUNT_TOKENS_SQL.sessions;
      const f = fake((call) => {
        if (call.sql === failing) throw new Error('42501');
        if (Object.values(PRUNE_ACCOUNT_TOKENS_SQL).includes(call.sql)) return [{ deleted: 1 }];
        return base([])(call);
      });
      const report = await new Janitor({ db: f.db, logger: log, params: PARAMS }).tick();
      expect(report).toMatchObject({ accountTokens: 4, failed: 1 });
      expect(log.lines.filter((l) => l.level === 'error')).toEqual([{ level: 'error', event: 'janitor.step_failed', fields: { task: 'sessions' } }]);
    });

    it('prunes the audit log of each company while it comes back full, at most stepsPerTask times; a failure names the company', async () => {
      const log = logger();
      const f = fake((call) => {
        if (call.sql === PRUNE_AUDIT_LOG_SQL && call.values[0] === ORG1) return [{ deleted: 1 }, { deleted: 1 }];
        if (call.sql === PRUNE_AUDIT_LOG_SQL) throw new Error('42501');
        return base([ORG1, ORG2])(call);
      });
      const report = await new Janitor({ db: f.db, logger: log, params: PARAMS, rowsPerStatement: 2, stepsPerTask: 3 }).tick();
      expect(callsOf(f.calls, PRUNE_AUDIT_LOG_SQL).map((c) => c.values[0])).toEqual([ORG1, ORG1, ORG1, ORG2]);
      expect(report).toMatchObject({ auditLog: 6, failed: 1 });
      expect(log.lines.filter((l) => l.level === 'error')).toEqual([
        { level: 'error', event: 'janitor.step_failed', fields: { orgId: ORG2, task: 'audit_log' } },
      ]);
    });

    it('a stop during the audit prune of a company starts no further statement of it', async () => {
      const held: { j: Janitor | null } = { j: null };
      const f = fake((call) => {
        if (call.sql === PRUNE_AUDIT_LOG_SQL) {
          void held.j?.stop();
          return [{ deleted: 1 }, { deleted: 1 }];
        }
        return base([ORG1, ORG2])(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 2, tickMs: 1_000_000 });
      held.j = j;
      expect(await j.tick()).toMatchObject({ auditLog: 2, companies: 1 });
      expect(callsOf(f.calls, PRUNE_AUDIT_LOG_SQL)).toHaveLength(1);
      expect(f.calls.some((c) => c.scope === ORG2)).toBe(false);
    });

    it('purges the deploys of an archived environment with its secret values, goes on while either is full, and counts both', async () => {
      let deploys = 0;
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: ENV }];
        if (call.sql === PURGE_DEPLOYS_SQL) return (deploys += 1) <= 2 ? [{ deleted: 1 }, { deleted: 1 }] : [{ deleted: 1 }];
        return base([], [{ org_id: ORG1, id: ENV, archived_at: ARCHIVED }])(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 2 });
      expect(await j.tick()).toMatchObject({ environments: 1, secretValues: 0, deploys: 5, failed: 0 });
      expect(callsOf(f.calls, PURGE_DEPLOYS_SQL).map((c) => [c.scope, c.values])).toEqual([
        [ORG1, [ORG1, ENV, 2]],
        [ORG1, [ORG1, ENV, 2]],
        [ORG1, [ORG1, ENV, 2]],
      ]);
      // one audit row per step that deleted something, with the environment and the counts
      expect(callsOf(f.calls, AUDIT_PURGE_SQL).map((c) => c.values.slice(2, 5))).toEqual([
        [ENV, 0, 2],
        [ENV, 0, 2],
        [ENV, 0, 1],
      ]);
      // the last step was short and nothing is left: remembered, not visited again
      const second = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 0 });
      expect(callsOf(f.calls.slice(second), LOCK_ARCHIVED_ENV_SQL)).toHaveLength(0);
    });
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

  describe('sign-up addresses (T-461)', () => {
    const signups = (calls: readonly Call[]): Call[] => calls.filter((c) => isSignupsDelete(c.sql));

    it('deletes them as dozor_system in batches of rowsPerStatement while a batch comes back full, at most stepsPerTask times', async () => {
      const answers = [2, 2, 2, 2];
      const f = fake((call) => (isSignupsDelete(call.sql) ? [{ n: answers.shift() ?? 0 }] : base([ORG1])(call)));
      const report = await janitor(f.db, { rowsPerStatement: 2, stepsPerTask: 3 }).tick();
      expect(signups(f.calls).map((c) => [c.scope, c.values])).toEqual([
        ['system', [90, 2]],
        ['system', [90, 2]],
        ['system', [90, 2]],
      ]);
      expect(report).toMatchObject({ orgSignups: 6, failed: 0 });
    });

    it('stops at the first short batch and counts what it deleted', async () => {
      const answers = [3, 1];
      const f = fake((call) => (isSignupsDelete(call.sql) ? [{ n: answers.shift() ?? 0 }] : base([])(call)));
      expect(await janitor(f.db, { rowsPerStatement: 3 }).tick()).toMatchObject({ orgSignups: 4, failed: 0 });
      expect(signups(f.calls)).toHaveLength(2);
      // nothing to delete: one statement, nothing counted
      const empty = fake(base([]));
      expect(await janitor(empty.db).tick()).toMatchObject({ orgSignups: 0, failed: 0 });
      expect(signups(empty.calls)).toHaveLength(1);
    });

    it('logs and counts a failing delete, or an answer without a count, and starts no further batch of that tick', async () => {
      for (const broken of [
        (): Row[] => {
          throw new Error('42501');
        },
        (): Row[] => [],
        (): Row[] => [{ n: 'many' }],
      ]) {
        const log = logger();
        const f = fake((call) => (isSignupsDelete(call.sql) ? broken() : base([])(call)));
        const report = await new Janitor({ db: f.db, logger: log, params: PARAMS }).tick();
        expect(report).toMatchObject({ orgSignups: 0, failed: 1 });
        expect(signups(f.calls)).toHaveLength(1);
        expect(log.lines.filter((l) => l.level === 'error')).toEqual([{ level: 'error', event: 'janitor.step_failed', fields: { task: 'org_signups' } }]);
      }
    });

    it('a failing step before it does not keep it from running', async () => {
      const f = fake((call) => {
        if (call.sql === PRUNE_IDEMPOTENCY_KEYS_SQL) throw new Error('42501');
        if (isSignupsDelete(call.sql)) return [{ n: 1 }];
        return base([])(call);
      });
      expect(await janitor(f.db).tick()).toMatchObject({ idempotencyKeys: 0, orgSignups: 1, failed: 1 });
    });

    it('a stop asked for during a batch starts no further one', async () => {
      const held: { j: Janitor | null } = { j: null };
      const f = fake((call) => {
        if (isSignupsDelete(call.sql)) {
          void held.j?.stop();
          return [{ n: 2 }];
        }
        return base([])(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 2, tickMs: 1_000_000 });
      held.j = j;
      expect(await j.tick()).toMatchObject({ orgSignups: 2 });
      expect(signups(f.calls)).toHaveLength(1);
    });
  });

  it('purges an archived environment step by step and counts its secret values', async () => {
    let purged = 0;
    const f = fake((call) => {
      if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: ENV }];
      if (call.sql === PURGE_SECRET_VALUES_SQL) return (purged += 1) === 1 ? [{ deleted: 1 }, { deleted: 1 }] : [];
      return base([], [{ org_id: ORG2, id: ENV, archived_at: ARCHIVED }])(call);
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

    /** A database over `w` that asks for a stop when the first step of company `at` starts. */
    function stoppingAt(w: ReturnType<typeof world>, at: string | undefined): { db: JanitorDatabases; held: { j: Janitor | null; stopping: Promise<void> | null } } {
      const held: { j: Janitor | null; stopping: Promise<void> | null } = { j: null, stopping: null };
      const db: JanitorDatabases = {
        system: (fn) => w.f.db.system(fn),
        tenant: async (orgId, fn) => {
          if (orgId === at && held.stopping === null) held.stopping = held.j?.stop() ?? null;
          return w.f.db.tenant(orgId, fn);
        },
      };
      return { db, held };
    }

    it('a stop mid-company keeps the cursor before that company, lists no archived environments, and the restart takes it again (T-330)', async () => {
      const w = world(100, 0);
      const { db, held } = stoppingAt(w, ORGS[1]);
      const j = janitor(db, { tickMs: 1_000_000 });
      held.j = j;
      const first = await j.tick();
      expect(held.stopping).not.toBeNull();
      await held.stopping;
      // the step in flight finished; the rest of ORGS[1] and every later company wait
      expect(first.companies).toBe(2);
      expect(w.visited()).toEqual([ORGS[0]]);
      expect(callsOf(w.f.calls, ARCHIVED_ENVS_SQL)).toHaveLength(0);
      expect(w.f.calls.filter((c) => /idempotency/.test(c.sql))).toHaveLength(0);
      j.start();
      await new Promise((resolve) => setImmediate(resolve));
      await j.stop();
      // the restarted janitor lists after ORGS[0], the last company finished: ORGS[1], cut by the stop, is taken again
      expect(callsOf(w.f.calls, COMPANIES_SQL).map((c) => c.values[0])).toEqual([null, ORGS[0]]);
    });

    it('a stop in the last company of a short page does not end the pass: the cursor stays before it (T-330)', async () => {
      const w = world(100, 0);
      const last = ORGS.at(-1);
      const { db, held } = stoppingAt(w, last);
      const j = janitor(db, { tickMs: 1_000_000 });
      held.j = j;
      await j.tick();
      await held.stopping;
      expect(w.visited()).toEqual(ORGS.slice(0, -1));
      j.start();
      await new Promise((resolve) => setImmediate(resolve));
      await j.stop();
      expect(callsOf(w.f.calls, COMPANIES_SQL).map((c) => c.values[0])).toEqual([null, ORGS.at(-2)]);
    });
  });

  it('carries a cursor over the archived environments by (company, id)', async () => {
    const f = fake(base([], [{ org_id: ORG1, id: ENV, archived_at: ARCHIVED }]));
    const j = janitor(f.db, { environmentsPerTick: 1 });
    await j.tick();
    await j.tick();
    expect(callsOf(f.calls, ARCHIVED_ENVS_SQL).map((c) => c.values.slice(1, 3))).toEqual([
      [null, null],
      [ORG1, ENV],
    ]);
  });

  describe('archived environments already purged (T-330)', () => {
    const ENV3 = '01900000-0000-7000-8000-0000000000e3';
    const visits = (calls: readonly Call[], from = 0): string[] => callsOf(calls.slice(from), LOCK_ARCHIVED_ENV_SQL).map((c) => String(c.values[1]));

    it('an environment whose purge finished is not visited again on later passes; archived again (another archived_at), it is', async () => {
      const envs: Row[] = [
        { org_id: ORG1, id: ENV, archived_at: ARCHIVED },
        { org_id: ORG1, id: ENV2, archived_at: ARCHIVED },
      ];
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: call.values[1] }];
        if (call.sql === PURGE_SECRET_VALUES_SQL) return [];
        return base([], envs)(call);
      });
      const j = janitor(f.db);
      expect(await j.tick()).toMatchObject({ environments: 2, failed: 0 });
      expect(visits(f.calls)).toEqual([ENV, ENV2]);
      // a short page: the next tick lists from the first environment again, and finds nothing left to do
      const second = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 0 });
      expect(callsOf(f.calls.slice(second), ARCHIVED_ENVS_SQL)).toHaveLength(1);
      expect(visits(f.calls, second)).toEqual([]);
      // restored and archived again: a new archive time, a new purge
      envs[1] = { org_id: ORG1, id: ENV2, archived_at: new Date(NOW - 35 * DAY_MS) };
      const third = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 1 });
      expect(visits(f.calls, third)).toEqual([ENV2]);
    });

    it(`remembers at most ${String(MAX_PURGED_ENVS)} environments; only those beyond are visited again, the others are not forgotten`, async () => {
      const hex = (i: number): string => i.toString(16).padStart(12, '0');
      const envs: Row[] = Array.from({ length: MAX_PURGED_ENVS + 1 }, (_, i) => ({ org_id: ORG1, id: `01900000-0000-7000-8000-${hex(i)}`, archived_at: ARCHIVED }));
      let locks = 0;
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) {
          locks += 1;
          return [{ id: call.values[1] }];
        }
        if (call.sql === PURGE_SECRET_VALUES_SQL) return [];
        if (call.sql === ARCHIVED_ENVS_SQL) return envs;
        return base([])(call);
      });
      const j = janitor(f.db, { environmentsPerTick: MAX_PURGED_ENVS + 2 });
      await j.tick();
      expect(locks).toBe(MAX_PURGED_ENVS + 1);
      f.calls.length = 0;
      expect(await j.tick()).toMatchObject({ environments: 1 });
      expect(callsOf(f.calls, LOCK_ARCHIVED_ENV_SQL).map((c) => c.values[1])).toEqual([envs.at(-1)?.['id']]);
      // archived again: the entry is replaced even when the memory is full
      envs[0] = { ...envs[0], archived_at: new Date(NOW - 35 * DAY_MS) };
      f.calls.length = 0;
      expect(await j.tick()).toMatchObject({ environments: 2 });
      f.calls.length = 0;
      expect(await j.tick()).toMatchObject({ environments: 1 });
    });

    it('a short purge step is not proof of an empty environment: a value it skipped as locked keeps the environment on the list (T-330 review)', async () => {
      const envs: Row[] = [{ org_id: ORG1, id: ENV, archived_at: ARCHIVED }];
      let left = true;
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: call.values[1] }];
        // SKIP LOCKED: the value another transaction holds is not in the page
        if (call.sql === PURGE_SECRET_VALUES_SQL) return [];
        // the plain read without a lock still sees it
        if (call.sql === ARCHIVED_ENV_VALUES_LEFT_SQL) return left ? [{ found: 1 }] : [];
        return base([], envs)(call);
      });
      const j = janitor(f.db);
      await j.tick();
      const second = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 1 });
      expect(callsOf(f.calls.slice(second), LOCK_ARCHIVED_ENV_SQL).map((c) => c.values[1])).toEqual([ENV]);
      const checks = callsOf(f.calls.slice(0, second), ARCHIVED_ENV_VALUES_LEFT_SQL);
      expect(checks.map((c) => [c.scope, c.values])).toEqual([[ORG1, [ORG1, ENV]]]);
      // the check runs in the transaction of the short step, after its deletes (secret values, then deploys, T-329)
      const purge = f.calls.findIndex((c) => c.sql === PURGE_SECRET_VALUES_SQL);
      expect(f.calls[purge + 1]?.sql).toBe(PURGE_DEPLOYS_SQL);
      expect(f.calls.indexOf(checks[0] as Call)).toBe(purge + 2);
      // the lock is gone and the value with it: now it is remembered
      left = false;
      await j.tick();
      const fourth = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 0 });
      expect(callsOf(f.calls.slice(fourth), LOCK_ARCHIVED_ENV_SQL)).toEqual([]);
    });

    it('a full step does not ask whether values are left (the next step deletes them)', async () => {
      let purged = 0;
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: call.values[1] }];
        if (call.sql === PURGE_SECRET_VALUES_SQL) return (purged += 1) === 1 ? [{ deleted: 1 }, { deleted: 1 }] : [{ deleted: 1 }];
        return base([], [{ org_id: ORG1, id: ENV, archived_at: ARCHIVED }])(call);
      });
      expect(await janitor(f.db, { rowsPerStatement: 2 }).tick()).toMatchObject({ secretValues: 3 });
      expect(callsOf(f.calls, ARCHIVED_ENV_VALUES_LEFT_SQL)).toHaveLength(1);
    });

    it('an environment not found under its lock, one whose purge failed, and one still full after stepsPerTask are visited again', async () => {
      const envs: Row[] = [
        { org_id: ORG1, id: ENV, archived_at: ARCHIVED },
        { org_id: ORG1, id: ENV2, archived_at: ARCHIVED },
        { org_id: ORG1, id: ENV3, archived_at: ARCHIVED },
      ];
      const f = fake((call) => {
        if (call.sql === LOCK_ARCHIVED_ENV_SQL) return call.values[1] === ENV ? [] : [{ id: call.values[1] }];
        if (call.sql === PURGE_SECRET_VALUES_SQL) {
          if (call.values[1] === ENV2) throw new Error('lock timeout');
          return [{ deleted: 1 }];
        }
        return base([], envs)(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 1, stepsPerTask: 2 });
      expect(await j.tick()).toMatchObject({ environments: 3, failed: 1, secretValues: 2 });
      const second = f.calls.length;
      expect(await j.tick()).toMatchObject({ environments: 3, failed: 1, secretValues: 2 });
      expect(visits(f.calls, second)).toEqual([ENV, ENV2, ENV3, ENV3]);
    });
  });

  describe('a page of corrupt incidents (T-330)', () => {
    const C1 = '01900000-0000-7000-8000-0000000000c1';
    const C2 = '01900000-0000-7000-8000-0000000000c2';
    const GOOD = '01900000-0000-7000-8000-0000000000c3';
    /** An open check incident as the statements return it, started and orphaned 40 days ago. */
    const incident = (id: string, over: Row = {}): Row => {
      const t = new Date(NOW - 40 * DAY_MS);
      return {
        id,
        kind: 'check',
        env_id: ENV,
        root_check_id: '01900000-0000-7000-8000-0000000000d9',
        root_service_id: '01900000-0000-7000-8000-0000000000f1',
        agent_id: null,
        severity: 'critical',
        status: 'triggered',
        started_at: t,
        acked_at: null,
        acked_by: null,
        resolved_at: null,
        escalated: false,
        escalation_level: 0,
        escalation_plan_base: 0,
        last_notified_at: t,
        last_step_at: t,
        last_alert_at: t,
        escalate_at: null,
        escalation_waits: null,
        maintenance: false,
        grouped_into: null,
        opened_round_at: t,
        closed_round_at: null,
        orphaned_since: t,
        last_round_at: null,
        ...over,
      };
    };
    /** Pages of one incident each after the cursor $6: two corrupt ones (a broken status), then one core closes. */
    const pages = (after: unknown): Row[] => {
      if (after === null || after === undefined) return [incident(C1, { status: 'paused' })];
      if (after === C1) return [incident(C2, { status: 'paused' })];
      if (after === C2) return [incident(GOOD)];
      return [];
    };
    const updates = (calls: readonly Call[]): unknown[] => calls.filter((c) => /^(WITH ch AS \()?UPDATE incidents/.test(c.sql)).map((c) => c.values[1]);

    it('orphans: the next step reads after the last incident of a full page, past stepsPerTask while the budget lasts, so a later one is closed', async () => {
      const log = logger();
      const f = fake((call) => {
        if (call.sql === ORPHANS_SQL) return pages(call.values[5]);
        if (/^(WITH ch AS \()?UPDATE incidents/.test(call.sql)) return [{ id: call.values[1] }];
        return base([ORG1])(call);
      });
      const report = await new Janitor({ db: f.db, logger: log, params: PARAMS, rowsPerStatement: 1, stepsPerTask: 1 }).tick();
      expect(callsOf(f.calls, ORPHANS_SQL).map((c) => c.values[5])).toEqual([null, C1, C2, GOOD]);
      expect(report).toMatchObject({ orphansClosed: 1, orphansCorrupt: 2, failed: 0 });
      expect(updates(f.calls)).toEqual([GOOD]);
      expect(log.lines.filter((l) => l.event === 'janitor.orphan_corrupt').map((l) => l.fields?.['incidentIds'])).toEqual([[C1], [C2]]);
    });

    it('max_open_days: the same cursor', async () => {
      const f = fake((call) => {
        if (call.sql === LIFECYCLE_RULES_SQL) return [{ part: 'd', env_id: null, doc: { max_open_days: 30 } }];
        if (call.sql === OVER_AGE_SQL) return pages(call.values[5]);
        if (/^(WITH ch AS \()?UPDATE incidents/.test(call.sql)) return [{ id: call.values[1] }];
        return base([ORG1])(call);
      });
      const report = await janitor(f.db, { rowsPerStatement: 1, stepsPerTask: 1 }).tick();
      expect(callsOf(f.calls, OVER_AGE_SQL).map((c) => c.values[5])).toEqual([null, C1, C2, GOOD]);
      expect(report).toMatchObject({ overAgeClosed: 1, orphansCorrupt: 2, failed: 0 });
      expect(updates(f.calls)).toEqual([GOOD]);
    });

    it('a spent budget ends the walk after stepsPerTask pages; the next tick goes on after the last incident read, a short page starts over', async () => {
      let now = 0;
      const f = fake((call) => {
        if (call.sql === ORPHANS_SQL) return pages(call.values[5]);
        if (/^(WITH ch AS \()?UPDATE incidents/.test(call.sql)) return [{ id: call.values[1] }];
        return base([ORG1])(call);
      });
      const j = janitor(f.db, { rowsPerStatement: 1, stepsPerTask: 2, budgetMs: 10, clock: () => (now += 100) });
      expect(await j.tick()).toMatchObject({ orphansClosed: 0, orphansCorrupt: 2 });
      expect(callsOf(f.calls, ORPHANS_SQL).map((c) => c.values[5])).toEqual([null, C1]);
      expect(await j.tick()).toMatchObject({ orphansClosed: 1, orphansCorrupt: 0 });
      expect(callsOf(f.calls, ORPHANS_SQL).map((c) => c.values[5])).toEqual([null, C1, C2, GOOD]);
      await j.tick();
      expect(callsOf(f.calls, ORPHANS_SQL).map((c) => c.values[5])).toEqual([null, C1, C2, GOOD, null, C1]);
    });

    it('the walks of two companies and of the two tasks keep their own cursors', async () => {
      let now = 0;
      const f = fake((call) => {
        if (call.sql === COMPANIES_SQL) return [ORG1, ORG2].filter((id) => typeof call.values[0] !== 'string' || id > call.values[0]).map((id) => ({ id }));
        if (call.sql === LIFECYCLE_RULES_SQL) return [{ part: 'd', env_id: null, doc: { max_open_days: 30 } }];
        if (call.sql === ORPHANS_SQL || call.sql === OVER_AGE_SQL) return pages(call.values[5]);
        if (/^(WITH ch AS \()?UPDATE incidents/.test(call.sql)) return [{ id: call.values[1] }];
        return base([])(call);
      });
      // past the budget at once: one company per tick, one step per task
      const j = janitor(f.db, { rowsPerStatement: 1, stepsPerTask: 1, budgetMs: 10, clock: () => (now += 100) });
      for (let i = 0; i < 4; i += 1) await j.tick();
      const of = (sql: string, org: string): unknown[] => callsOf(f.calls, sql).filter((c) => c.scope === org).map((c) => c.values[5]);
      expect([of(ORPHANS_SQL, ORG1), of(ORPHANS_SQL, ORG2), of(OVER_AGE_SQL, ORG1), of(OVER_AGE_SQL, ORG2)]).toEqual([
        [null, C1],
        [null, C1],
        [null, C1],
        [null, C1],
      ]);
    });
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
