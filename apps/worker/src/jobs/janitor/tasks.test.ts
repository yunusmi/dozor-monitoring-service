import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { DAY_MS } from './params.ts';
import { ORPHANS_SQL } from './statements.ts';
import { closeOrphans, MAX_ROWS_PER_STATEMENT, pruneAckTokens, pruneHeartbeatRuns, pruneInvites, pruneRounds, purgeArchivedEnv } from './tasks.ts';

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

const input = { at: AT, orphanDays: 7, ackOnResolve: 'leave_null' as const, limit: 50, newId: () => '01900000-0000-7000-8000-0000000000ee' };

describe('closeOrphans', () => {
  it('asks for candidates at or past at - orphanDays and closes them as core says: resolved, orphaned, timers off, no outbox', async () => {
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 7 * DAY_MS)] : [{ id: INC }]));
    const step = await closeOrphans(fake.query, ORG, input);
    expect(step).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(fake.calls[0]?.values).toEqual([ORG, new Date(AT - 7 * DAY_MS), 50]);
    const update = fake.calls[1];
    expect(update?.sql).toMatch(/^UPDATE incidents SET status = \$3, resolved_at = \$4, escalate_at = \$5, closed_round_at = \$6 WHERE org_id = \$1 AND id = \$2 AND status IS NOT DISTINCT FROM \$7 RETURNING id$/);
    expect(update?.values).toEqual([ORG, INC, 'resolved', new Date(AT), null, null, 'triggered']);
    const events = fake.calls[2];
    expect(events?.sql).toMatch(/^INSERT INTO incident_events /);
    expect(JSON.parse(String(events?.values[5]))).toEqual({ reason: 'orphaned', mttrMs: 10 * DAY_MS });
    expect(fake.calls.some((c) => /outbox/i.test(c.sql))).toBe(false);
    expect(fake.calls).toHaveLength(3);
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

  it.each([
    ['at', { at: Number.NaN }],
    ['orphanDays', { orphanDays: 0 }],
    ['orphanDays', { orphanDays: Number.NaN }],
    ['limit', { limit: 0 }],
    ['limit', { limit: MAX_ROWS_PER_STATEMENT + 1 }],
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
  ] as const;

  it.each(steps)('%s counts the deleted rows and passes the cutoff and the limit', async (name, step) => {
    const fake = recorder(() => [{ deleted: 1 }, { deleted: 1 }]);
    expect(await step(fake.query, cutoff, 2)).toBe(2);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.values).toContain(cutoff);
    expect(fake.calls[0]?.values.at(-1)).toBe(2);
    // heartbeat_runs has no UPDATE right for a row lock: its DELETE locks the rows itself (statements.ts)
    if (name !== 'pruneHeartbeatRuns') expect(fake.calls[0]?.sql).toMatch(/FOR UPDATE (OF [a-z] )?SKIP LOCKED/);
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
