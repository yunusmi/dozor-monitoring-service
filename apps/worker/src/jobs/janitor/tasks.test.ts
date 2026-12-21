import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { DAY_MS } from './params.ts';
import { ARCHIVED_ENV_VALUES_LEFT_SQL, LIFECYCLE_RULES_SQL, LOCK_ARCHIVED_ENV_SQL, ORPHANS_SQL, OVER_AGE_SQL, PRUNE_HEARTBEAT_RUNS_SQL, PURGE_SECRET_VALUES_SQL } from './statements.ts';
import { closeOrphanPage, closeOrphans, closeOverAge, closeOverAgePage, companyLifecycle, MAX_LIFECYCLE_ENVS, MAX_ROWS_PER_STATEMENT, pruneAccountIdempotencyKeys, pruneAckTokens, pruneHeartbeatRuns, pruneIdempotencyKeys, pruneInvites, pruneRounds, purgeArchivedEnv, purgeArchivedEnvStep } from './tasks.ts';

const ORG = '01900000-0000-7000-8000-0000000000aa';
const INC = '01900000-0000-7000-8000-0000000000c1';
const AT = Date.UTC(2026, 11, 5, 12);

interface Call {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function recorder(answer: (sql: string) => Row[]): { query: (sql: string, values?: readonly unknown[]) => Promise<Row[]>; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    query: (sql, values = []) => {
      calls.push({ sql, values });
      return Promise.resolve(answer(sql));
    },
  };
}

/** An open incident row as the driver returns it (times as dates). */
function incidentRow(orphanedSince: number, over: Row = {}): Row {
  const t = new Date(AT - 10 * DAY_MS);
  return {
    id: INC,
    kind: 'check',
    env_id: '01900000-0000-7000-8000-0000000000e1',
    root_check_id: '01900000-0000-7000-8000-0000000000c9',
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
    escalate_at: new Date(AT + 60_000),
    escalation_waits: 'deleted_check',
    maintenance: false,
    grouped_into: null,
    opened_round_at: t,
    closed_round_at: null,
    orphaned_since: new Date(orphanedSince),
    last_round_at: null,
    ...over,
  };
}

const input = { at: AT, orphanDays: 7, ackOnResolve: 'leave_null' as const, limit: 50, newId: () => '01900000-0000-7000-8000-0000000000ee', realtime: null };

describe('closeOrphans', () => {
  it('asks for candidates at or past at - orphanDays and closes them as core says: resolved, orphaned, timers off, no outbox', async () => {
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 7 * DAY_MS)] : [{ id: INC }]));
    const step = await closeOrphans(fake.query, ORG, input);
    expect(step).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(fake.calls[0]?.values).toEqual([ORG, new Date(AT - 7 * DAY_MS), 50, [], [], null]);
    const update = fake.calls[1];
    expect(update?.sql).toMatch(/^UPDATE incidents SET status = \$3, resolved_at = \$4, escalate_at = \$5, closed_round_at = \$6 WHERE org_id = \$1 AND id = \$2 AND status IS NOT DISTINCT FROM \$7 RETURNING id$/);
    expect(update?.values).toEqual([ORG, INC, 'resolved', new Date(AT), null, null, 'triggered']);
    const events = fake.calls[2];
    expect(events?.sql).toMatch(/^INSERT INTO incident_events /);
    expect(JSON.parse(String(events?.values[5]))).toEqual({ reason: 'orphaned', mttrMs: 10 * DAY_MS });
    expect(fake.calls.some((c) => /outbox/i.test(c.sql))).toBe(false);
    expect(fake.calls).toHaveLength(3);
  });

  it('T-378 with the realtime logger (as janitor.ts calls it): the incident.resolved event rides in the UPDATE, no statement more', async () => {
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 7 * DAY_MS)] : [{ id: INC }]));
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    expect(await closeOrphans(fake.query, ORG, { ...input, realtime: logger })).toEqual({ closed: 1, corruptIds: [], read: 1 });
    const update = fake.calls[1];
    expect(update?.sql).toMatch(
      /^WITH ch AS \(UPDATE incidents SET status = \$3, resolved_at = \$4, escalate_at = \$5, closed_round_at = \$6 WHERE org_id = \$1 AND id = \$2 AND status IS NOT DISTINCT FROM \$7 RETURNING id\), rt AS \(INSERT INTO outbox \(org_id, kind, payload\)\s+SELECT \$1, 'realtime', jsonb_set\(\$8::jsonb, '\{event,data,number\}', to_jsonb\(i\.number\)\) FROM ch JOIN incidents i ON i\.org_id = \$1 AND i\.id = ch\.id\) SELECT ch\.id FROM ch$/,
    );
    expect(JSON.parse(String(update?.values[7]))).toEqual({
      v: 1,
      event: {
        type: 'incident.resolved',
        org_id: ORG,
        env_id: '01900000-0000-7000-8000-0000000000e1',
        at: new Date(AT).toISOString(),
        data: { incident_id: INC, number: Number.MAX_SAFE_INTEGER, status: 'resolved', severity: 'critical' },
      },
    });
    // no notify row: only the INSERT of the events follows
    expect(fake.calls.map((c) => c.sql.slice(0, 30))).toEqual([ORPHANS_SQL.slice(0, 30), 'WITH ch AS (UPDATE incidents S', 'INSERT INTO incident_events (o']);
  });

  it('keeps an incident one millisecond inside the boundary open even if the statement returned it (core decides again)', async () => {
    const fake = recorder(() => [incidentRow(AT - 7 * DAY_MS + 1)]);
    expect(await closeOrphans(fake.query, ORG, input)).toEqual({ closed: 0, corruptIds: [], read: 1 });
    expect(fake.calls).toHaveLength(1);
  });

  it('passes the round cursor of a switched-off check on as the round clock of the closing', async () => {
    const roundAt = AT - 8 * DAY_MS;
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(roundAt, { last_round_at: new Date(roundAt) })] : [{ id: INC }]));
    await closeOrphans(fake.query, ORG, input);
    expect(fake.calls[1]?.values[5]).toEqual(new Date(roundAt));
  });

  it('leaves a row with a broken column open and reports it', async () => {
    const fake = recorder(() => [incidentRow(AT - 8 * DAY_MS, { status: 'paused' })]);
    expect(await closeOrphans(fake.query, ORG, input)).toEqual({ closed: 0, corruptIds: [INC], read: 1 });
    expect(fake.calls).toHaveLength(1);
  });

  it('throws (the step rolls back) when the conditional UPDATE matches nothing under the lock', async () => {
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 8 * DAY_MS)] : []));
    await expect(closeOrphans(fake.query, ORG, input)).rejects.toThrow(/changed under its lock/);
  });

  it('reads after the cursor and returns the id of the last candidate read, also of a corrupt one (T-330)', async () => {
    const after = '01900000-0000-7000-8000-0000000000b0';
    const fake = recorder(() => [incidentRow(AT - 8 * DAY_MS, { status: 'paused' })]);
    expect(await closeOrphanPage(fake.query, ORG, { ...input, after })).toEqual({ closed: 0, corruptIds: [INC], read: 1, lastId: INC });
    expect(fake.calls[0]?.values[5]).toBe(after);
    const none = recorder(() => []);
    expect(await closeOrphanPage(none.query, ORG, { ...input, after })).toEqual({ closed: 0, corruptIds: [], read: 0, lastId: null });
  });

  it.each([
    ['at', { at: Number.NaN }],
    ['orphanDays', { orphanDays: 0 }],
    ['orphanDays', { orphanDays: Number.NaN }],
    ['limit', { limit: 0 }],
    ['limit', { limit: MAX_ROWS_PER_STATEMENT + 1 }],
    ['after', { after: 'not-an-id' }],
    ['after', { after: '' }],
  ])('refuses a malformed %s before any statement', async (_, over) => {
    const fake = recorder(() => []);
    await expect(closeOrphans(fake.query, ORG, { ...input, ...over })).rejects.toThrow(RangeError);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('the delete steps', () => {
  const cutoff = new Date(AT - 30 * DAY_MS);
  const steps = [
    ['pruneRounds', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneRounds(q, ORG, c, 60, l)],
    ['pruneHeartbeatRuns', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneHeartbeatRuns(q, ORG, c, l)],
    ['pruneAckTokens', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneAckTokens(q, ORG, c, l)],
    ['pruneInvites', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneInvites(q, ORG, c, l)],
    ['pruneIdempotencyKeys', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneIdempotencyKeys(q, c, l)],
    ['pruneAccountIdempotencyKeys', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneAccountIdempotencyKeys(q, c, l)],
  ] as const;
  /** No UPDATE right for a row lock: these DELETEs lock their rows themselves (statements.ts). */
  const withoutRowLock: readonly string[] = ['pruneHeartbeatRuns', 'pruneIdempotencyKeys', 'pruneAccountIdempotencyKeys'];

  it.each(steps)('%s counts the deleted rows and passes the cutoff and the limit', async (name, step) => {
    const fake = recorder(() => [{ deleted: 1 }, { deleted: 1 }]);
    expect(await step(fake.query, cutoff, 2)).toBe(2);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.values).toContain(cutoff);
    expect(fake.calls[0]?.values.at(-1)).toBe(2);
    if (!withoutRowLock.includes(name)) expect(fake.calls[0]?.sql).toMatch(/FOR UPDATE (OF [a-z] )?SKIP LOCKED/);
    else expect(fake.calls[0]?.sql).not.toMatch(/FOR UPDATE/);
    expect(fake.calls[0]?.sql).not.toMatch(/audit_log/);
  });

  it.each(steps)('%s refuses an invalid cutoff or limit before any statement', async (_, step) => {
    for (const [c, l] of [
      [new Date(Number.NaN), 10],
      [cutoff, 0],
      [cutoff, 1.5],
      [cutoff, MAX_ROWS_PER_STATEMENT + 1],
    ] as const) {
      const fake = recorder(() => []);
      await expect(step(fake.query, c, l)).rejects.toThrow(RangeError);
      expect(fake.calls).toHaveLength(0);
    }
  });

  it('the idempotency keys are deleted by their expiry only, strictly before the cutoff, across companies (T-358)', async () => {
    for (const step of [pruneIdempotencyKeys, pruneAccountIdempotencyKeys]) {
      const fake = recorder(() => []);
      expect(await step(fake.query, cutoff, 500)).toBe(0);
      expect(fake.calls[0]?.values).toEqual([cutoff, 500]);
      // the CTE and the DELETE both state the rule; nothing narrows by company, nothing else decides
      expect(fake.calls[0]?.sql.match(/expires_at < \$1/g)).toHaveLength(2);
      expect(fake.calls[0]?.sql).not.toMatch(/<=|completed_at|org_id = \$/);
      expect(fake.calls[0]?.sql).toMatch(/ORDER BY expires_at, /);
    }
  });

  it('pruneHeartbeatRuns asks once per check, not per start, whether an end signal came (T-330: not quadratic for start-only jobs)', () => {
    // the newest end signal is looked up in the lateral of the check (correlated to c), never in a subquery correlated to the candidate x:
    // the greatest of the newest ping, finish and fail, one lookup of one event each (T-192: each one descent of heartbeat_runs_event_idx)
    expect(PRUNE_HEARTBEAT_RUNS_SQL).not.toMatch(/event IN/);
    for (const event of ['ping', 'finish', 'fail']) {
      expect(PRUNE_HEARTBEAT_RUNS_SQL.match(new RegExp(`n\\.event = '${event}'`, 'g'))).toHaveLength(1);
      expect(PRUNE_HEARTBEAT_RUNS_SQL).toMatch(new RegExp(`n\\.check_id = c\\.id AND n\\.event = '${event}' ORDER BY n\\.at DESC LIMIT 1\\)`));
    }
    expect(PRUNE_HEARTBEAT_RUNS_SQL).toMatch(/SELECT greatest\(\(SELECT n\.at FROM heartbeat_runs n\s/);
    // a candidate asks only for a newer signal of its own event
    expect(PRUNE_HEARTBEAT_RUNS_SQL.match(/n\.at > x\.at/g)).toHaveLength(1);
    expect(PRUNE_HEARTBEAT_RUNS_SQL).toMatch(/n\.event = x\.event AND n\.at > x\.at/);
    // and only for a check with a signal past the window
    expect(PRUNE_HEARTBEAT_RUNS_SQL).toMatch(/WHERE EXISTS \(SELECT 1 FROM heartbeat_runs y WHERE y\.org_id = c\.org_id AND y\.check_id = c\.id AND y\.at < \$2\)/);
  });

  it('purgeArchivedEnvStep calls an environment empty only when a read without a lock finds no value after a short step (T-330 review)', async () => {
    const env = '01900000-0000-7000-8000-0000000000e9';
    const answer = (deleted: number, left: boolean) => (sql: string): Row[] => {
      if (sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: env }];
      if (sql === PURGE_SECRET_VALUES_SQL) return Array.from({ length: deleted }, () => ({ deleted: 1 }));
      return left ? [{ found: 1 }] : [];
    };
    const skipped = recorder(answer(1, true));
    expect(await purgeArchivedEnvStep(skipped.query, ORG, env, cutoff, 10)).toEqual({ deleted: 1, empty: false });
    expect(skipped.calls.map((c) => c.sql)).toEqual([LOCK_ARCHIVED_ENV_SQL, PURGE_SECRET_VALUES_SQL, ARCHIVED_ENV_VALUES_LEFT_SQL]);
    expect(skipped.calls[2]?.values).toEqual([ORG, env]);
    // the check takes no lock, so a held value is seen
    expect(ARCHIVED_ENV_VALUES_LEFT_SQL).not.toMatch(/FOR |SKIP/);
    expect(await purgeArchivedEnvStep(recorder(answer(0, false)).query, ORG, env, cutoff, 10)).toEqual({ deleted: 0, empty: true });
    const full = recorder(answer(10, false));
    expect(await purgeArchivedEnvStep(full.query, ORG, env, cutoff, 10)).toEqual({ deleted: 10, empty: false });
    expect(full.calls).toHaveLength(2);
    const gone = recorder(() => []);
    expect(await purgeArchivedEnvStep(gone.query, ORG, env, cutoff, 10)).toBeNull();
    expect(gone.calls).toHaveLength(1);
  });

  it('pruneRounds refuses a keep below one', async () => {
    const fake = recorder(() => []);
    await expect(pruneRounds(fake.query, ORG, cutoff, 0, 10)).rejects.toThrow(RangeError);
    expect(fake.calls).toHaveLength(0);
  });

  it('purgeArchivedEnv deletes nothing when the environment is not archived long enough, restored, or held', async () => {
    const env = '01900000-0000-7000-8000-0000000000e9';
    const none = recorder(() => []);
    expect(await purgeArchivedEnv(none.query, ORG, env, cutoff, 10)).toBeNull();
    expect(none.calls).toHaveLength(1);
    expect(none.calls[0]?.sql).toMatch(/FOR SHARE SKIP LOCKED/);
    const found = recorder((sql) => (sql.includes('FROM environments') ? [{ id: env }] : [{ deleted: 1 }]));
    expect(await purgeArchivedEnv(found.query, ORG, env, cutoff, 10)).toBe(1);
    expect(found.calls[1]?.values).toEqual([ORG, env, 10]);
  });
});

const ENV1 = '01900000-0000-7000-8000-0000000000e1';
const ENV2 = '01900000-0000-7000-8000-0000000000e2';

describe('closeOrphans with the alert rules per environment (T-339)', () => {
  it('passes each environment\'s cutoff to the statement and lets core decide each with its own days', async () => {
    // ENV1 3 days: an incident orphaned exactly 3 days ago closes; the company default 7 would not have closed it
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 3 * DAY_MS)] : [{ id: INC }]));
    const step = await closeOrphans(fake.query, ORG, { ...input, envDays: new Map([[ENV1, 3], [ENV2, 30]]) });
    expect(step).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(fake.calls[0]?.values).toEqual([ORG, new Date(AT - 7 * DAY_MS), 50, [ENV1, ENV2], [new Date(AT - 3 * DAY_MS), new Date(AT - 30 * DAY_MS)], null]);
  });

  it('one millisecond inside the days of the environment: open', async () => {
    const fake = recorder(() => [incidentRow(AT - 3 * DAY_MS + 1)]);
    expect(await closeOrphans(fake.query, ORG, { ...input, envDays: new Map([[ENV1, 3]]) })).toMatchObject({ closed: 0, read: 1 });
  });

  it('an environment not listed takes the company days', async () => {
    const fake = recorder(() => [incidentRow(AT - 3 * DAY_MS)]);
    expect(await closeOrphans(fake.query, ORG, { ...input, envDays: new Map([[ENV2, 3]]) })).toMatchObject({ closed: 0, read: 1 });
  });

  it('a malformed number of days of an environment is refused before any statement', async () => {
    for (const days of [0, 1.5, Number.NaN]) {
      const fake = recorder(() => []);
      await expect(closeOrphans(fake.query, ORG, { ...input, envDays: new Map([[ENV1, days]]) })).rejects.toThrow(RangeError);
      expect(fake.calls).toHaveLength(0);
    }
  });
});

describe('closeOverAge (max_open_days, T-339)', () => {
  const age = { at: AT, ackOnResolve: 'leave_null' as const, limit: 50, newId: () => '01900000-0000-7000-8000-0000000000ee', realtime: null };
  /** An incident started `startedAgo` ms before AT. */
  const started = (startedAgo: number, over: Row = {}) => incidentRow(0, { started_at: new Date(AT - startedAgo), ...over });

  it('no limit anywhere (null): no statement, nothing closed', async () => {
    const fake = recorder(() => []);
    expect(await closeOverAge(fake.query, ORG, { ...age, maxOpenDays: null, envMaxOpenDays: new Map([[ENV1, null]]) })).toEqual({ closed: 0, corruptIds: [], read: 0 });
    expect(fake.calls).toHaveLength(0);
  });

  it('exactly max_open_days open: closed like an orphan (resolved, reason orphaned, no outbox), the cutoffs per environment', async () => {
    const fake = recorder((sql) => (sql === OVER_AGE_SQL ? [started(30 * DAY_MS)] : [{ id: INC }]));
    const step = await closeOverAge(fake.query, ORG, { ...age, maxOpenDays: null, envMaxOpenDays: new Map<string, number | null>([[ENV1, 30], [ENV2, null]]) });
    expect(step).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(fake.calls[0]?.values).toEqual([ORG, null, [ENV1, ENV2], [new Date(AT - 30 * DAY_MS), null], 50, null]);
    expect(fake.calls[1]?.values.slice(2, 4)).toEqual(['resolved', new Date(AT)]);
    expect(JSON.parse(String(fake.calls[2]?.values[5]))).toMatchObject({ reason: 'orphaned' });
    expect(fake.calls.some((c) => /outbox/i.test(c.sql))).toBe(false);
  });

  it('reads after the cursor (T-330) and refuses a malformed one before any statement', async () => {
    const after = '01900000-0000-7000-8000-0000000000b0';
    const fake = recorder(() => [started(40 * DAY_MS, { status: 'paused' })]);
    expect(await closeOverAgePage(fake.query, ORG, { ...age, maxOpenDays: 30, envMaxOpenDays: new Map(), after })).toEqual({ closed: 0, corruptIds: [INC], read: 1, lastId: INC });
    expect(fake.calls[0]?.values[5]).toBe(after);
    const bad = recorder(() => []);
    await expect(closeOverAge(bad.query, ORG, { ...age, maxOpenDays: 30, envMaxOpenDays: new Map(), after: 'x' })).rejects.toThrow(RangeError);
    expect(bad.calls).toHaveLength(0);
  });

  it('one millisecond younger than max_open_days: open (core decides again)', async () => {
    const fake = recorder(() => [started(30 * DAY_MS - 1)]);
    expect(await closeOverAge(fake.query, ORG, { ...age, maxOpenDays: 30, envMaxOpenDays: new Map() })).toMatchObject({ closed: 0, read: 1 });
    expect(fake.calls[0]?.values).toEqual([ORG, new Date(AT - 30 * DAY_MS), [], [], 50, null]);
  });

  it('a row of an environment without a limit is a defect: the step throws (rolls back)', async () => {
    const fake = recorder(() => [started(400 * DAY_MS)]);
    await expect(closeOverAge(fake.query, ORG, { ...age, maxOpenDays: 30, envMaxOpenDays: new Map([[ENV1, null]]) })).rejects.toThrow(/without an age limit/);
  });

  it('malformed days are refused before any statement', async () => {
    for (const days of [0, -1, 2.5, Number.NaN]) {
      const fake = recorder(() => []);
      await expect(closeOverAge(fake.query, ORG, { ...age, maxOpenDays: days, envMaxOpenDays: new Map() })).rejects.toThrow(RangeError);
      await expect(closeOverAge(fake.query, ORG, { ...age, maxOpenDays: null, envMaxOpenDays: new Map([[ENV1, days]]) })).rejects.toThrow(RangeError);
      expect(fake.calls).toHaveLength(0);
    }
  });
});

describe('companyLifecycle (T-339): interim -> company defaults -> environment override', () => {
  const rows = (defaults: unknown, envs: readonly [string, unknown][]) => (sql: string): Row[] =>
    sql === LIFECYCLE_RULES_SQL ? [...(defaults === undefined ? [] : [{ part: 'd', env_id: null, doc: defaults }]), ...envs.map(([env, doc]) => ({ part: 'e', env_id: env, doc }))] : [];

  it('nothing stored: the janitor\'s days and no age limit everywhere', async () => {
    const fake = recorder(rows(undefined, [[ENV1, null]]));
    const l = await companyLifecycle(fake.query, ORG, 7);
    expect(l).toEqual({ fallback: { orphanDays: 7, maxOpenDays: null }, byEnv: new Map([[ENV1, { orphanDays: 7, maxOpenDays: null }]]), problems: [] });
    expect(fake.calls[0]?.values).toEqual([ORG, MAX_LIFECYCLE_ENVS + 1]);
  });

  it('the company defaults, then the override field by field (max_open_days null in the override is "never")', async () => {
    const fake = recorder(rows({ orphan_close_days: 3, max_open_days: 30 }, [[ENV1, null], [ENV2, { max_open_days: null }]]));
    const l = await companyLifecycle(fake.query, ORG, 7);
    expect(l.fallback).toEqual({ orphanDays: 3, maxOpenDays: 30 });
    expect(l.byEnv.get(ENV1)).toEqual({ orphanDays: 3, maxOpenDays: 30 });
    expect(l.byEnv.get(ENV2)).toEqual({ orphanDays: 3, maxOpenDays: null });
  });

  it('an unusable override: that environment fails closed to the interim lifecycle; reported by part and field', async () => {
    const fake = recorder(rows({ orphan_close_days: 3 }, [[ENV1, { max_open_days: 'soon' }], [ENV2, { orphan_close_days: 2 }]]));
    const l = await companyLifecycle(fake.query, ORG, 7);
    expect(l.byEnv.get(ENV1)).toEqual({ orphanDays: 7, maxOpenDays: null });
    expect(l.byEnv.get(ENV2)).toEqual({ orphanDays: 2, maxOpenDays: null });
    expect(l.problems).toEqual([{ part: 'override', field: 'max_open_days', envId: ENV1 }]);
    expect(JSON.stringify(l.problems)).not.toContain('soon');
  });

  it('unusable defaults: every environment fails closed to the interim lifecycle, reported once', async () => {
    const fake = recorder(rows([1, 2], [[ENV1, { orphan_close_days: 2 }], [ENV2, null]]));
    const l = await companyLifecycle(fake.query, ORG, 7);
    expect([l.fallback, l.byEnv.get(ENV1), l.byEnv.get(ENV2)]).toEqual([{ orphanDays: 7, maxOpenDays: null }, { orphanDays: 7, maxOpenDays: null }, { orphanDays: 7, maxOpenDays: null }]);
    expect(l.problems).toEqual([{ part: 'defaults', field: '(document)', envId: null }]);
  });
});
