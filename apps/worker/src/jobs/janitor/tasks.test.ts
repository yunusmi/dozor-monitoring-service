import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { DAY_MS } from './params.ts';
import {
  ACCOUNT_TOKEN_TABLES,
  ARCHIVED_ENV_VALUES_LEFT_SQL,
  AUDIT_CLOSINGS_SQL,
  AUDIT_PURGE_SQL,
  LIFECYCLE_RULES_SQL,
  LOCK_ARCHIVED_ENV_SQL,
  LOCK_COMPANY_SQL,
  ORPHANS_SQL,
  OVER_AGE_SQL,
  PRUNE_ACCOUNT_TOKENS_SQL,
  PRUNE_AUDIT_LOG_SQL,
  PRUNE_HEARTBEAT_RUNS_SQL,
  PRUNE_OUTBOX_SQL,
  PURGE_DEPLOYS_SQL,
  PURGE_SECRET_VALUES_SQL,
} from './statements.ts';
import {
  closeOrphanPage,
  closeOrphans,
  closeOverAge,
  closeOverAgePage,
  companyLifecycle,
  MAX_LIFECYCLE_ENVS,
  MAX_ROWS_PER_STATEMENT,
  pruneAccountIdempotencyKeys,
  pruneAccountTokens,
  pruneAckTokens,
  pruneAuditLog,
  pruneHeartbeatRuns,
  pruneIdempotencyKeys,
  pruneInvites,
  pruneOutbox,
  pruneRounds,
  purgeArchivedEnv,
  purgeArchivedEnvStep,
} from './tasks.ts';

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
    // T-329: the company row FOR KEY SHARE, then one audit row per closing, actor and source system, in the transaction of the closing
    expect(fake.calls.slice(3).map((c) => c.sql)).toEqual([LOCK_COMPANY_SQL, AUDIT_CLOSINGS_SQL]);
    expect(fake.calls[3]?.values).toEqual([ORG]);
    const audit = fake.calls[4]?.values ?? [];
    expect(audit.slice(2)).toEqual(['orphaned', 'janitor.incident_close', 'system']);
    expect(audit[0]).toBe(ORG);
    expect(JSON.parse(String(audit[1]))).toEqual([
      { id: '01900000-0000-7000-8000-0000000000ee', incident: INC, env: '01900000-0000-7000-8000-0000000000e1', before: 'triggered' },
    ]);
    expect(AUDIT_CLOSINGS_SQL).toMatch(/'system', NULL, \$4, 'incident'/);
    expect(fake.calls).toHaveLength(5);
  });

  it('T-329: the step throws (rolls back) when the audit rows of the closings are not all written', async () => {
    const fake = recorder((sql) => (sql === ORPHANS_SQL ? [incidentRow(AT - 7 * DAY_MS)] : sql === AUDIT_CLOSINGS_SQL ? [] : [{ id: INC }]));
    await expect(closeOrphans(fake.query, ORG, input)).rejects.toThrow(/audit rows of the closings/);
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
    // no notify row: only the INSERT of the events follows, then the audit row of the closing (T-329)
    expect(fake.calls.map((c) => c.sql.slice(0, 30))).toEqual([
      ORPHANS_SQL.slice(0, 30),
      'WITH ch AS (UPDATE incidents S',
      'INSERT INTO incident_events (o',
      LOCK_COMPANY_SQL.slice(0, 30),
      AUDIT_CLOSINGS_SQL.slice(0, 30),
    ]);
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
    ...ACCOUNT_TOKEN_TABLES.map(
      (t) => [`pruneAccountTokens ${t.table}`, (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneAccountTokens(q, t, c, l)] as const,
    ),
    ['pruneAuditLog', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneAuditLog(q, ORG, c, l)],
    ['pruneOutbox', (q: Parameters<typeof pruneHeartbeatRuns>[0], c: Date, l: number) => pruneOutbox(q, c, l)],
  ] as const;
  /** No UPDATE right for a row lock: these DELETEs lock their rows themselves (statements.ts). */
  const withoutRowLock: readonly string[] = [
    'pruneHeartbeatRuns',
    'pruneIdempotencyKeys',
    'pruneAccountIdempotencyKeys',
    'pruneAuditLog',
    ...ACCOUNT_TOKEN_TABLES.map((t) => `pruneAccountTokens ${t.table}`),
  ];

  it.each(steps)('%s counts the deleted rows and passes the cutoff and the limit', async (name, step) => {
    const fake = recorder(() => [{ deleted: 1 }, { deleted: 1 }]);
    expect(await step(fake.query, cutoff, 2)).toBe(2);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.values).toContain(cutoff);
    expect(fake.calls[0]?.values.at(-1)).toBe(2);
    if (!withoutRowLock.includes(name)) expect(fake.calls[0]?.sql).toMatch(/FOR UPDATE (OF [a-z] )?SKIP LOCKED/);
    else expect(fake.calls[0]?.sql).not.toMatch(/FOR UPDATE/);
    if (name !== 'pruneAuditLog') expect(fake.calls[0]?.sql).not.toMatch(/audit_log/);
  });

  it('the account tokens (T-329) go by the moment they ended, the expression of their index, strictly before the cutoff, across accounts', async () => {
    for (const t of ACCOUNT_TOKEN_TABLES) {
      const fake = recorder(() => []);
      expect(await pruneAccountTokens(fake.query, t, cutoff, 500)).toBe(0);
      const sql = fake.calls[0]?.sql ?? '';
      expect(sql).toBe(PRUNE_ACCOUNT_TOKENS_SQL[t.task]);
      expect(fake.calls[0]?.values).toEqual([cutoff, 500]);
      // the CTE and the DELETE both state the rule (the DELETE on the row it locked); never by user, never <=
      expect(sql).toContain(`WHERE ${t.ended} < $1`);
      expect(sql).toContain(`ORDER BY ${t.ended}, id`);
      expect(sql.match(/ < \$1/g)).toHaveLength(2);
      expect(sql).not.toMatch(/<=|user_id/);
      // the DELETE re-checks the row it locked (d.), not the snapshot of the CTE
      expect(sql).toMatch(/AND least\(d\.expires_at(, d\.(used_at|revoked_at|consumed_at))+\) < \$1/);
    }
    // the five tables of the task, refresh tokens before sessions (a session takes its tokens with it)
    expect(ACCOUNT_TOKEN_TABLES.map((t) => t.table)).toEqual(['refresh_tokens', 'sessions', 'password_reset_tokens', 'pairing_codes', 'email_codes']);
  });

  it('the audit log (T-329) is pruned per company, strictly before the cutoff, keeping the newest agents.trafficDep entry of each pair', async () => {
    const fake = recorder(() => []);
    expect(await pruneAuditLog(fake.query, ORG, cutoff, 500)).toBe(0);
    expect(fake.calls[0]?.values).toEqual([ORG, cutoff, 500]);
    expect(PRUNE_AUDIT_LOG_SQL).toMatch(/WHERE a\.org_id = \$1 AND a\.at < \$2/);
    expect(PRUNE_AUDIT_LOG_SQL).toMatch(/WHERE d\.org_id = \$1 AND .* AND d\.at < \$2/);
    expect(PRUNE_AUDIT_LOG_SQL).toMatch(/a\.object_type = 'service_dep' AND a\.action = 'agents\.trafficDep'/);
    expect(PRUNE_AUDIT_LOG_SQL).toMatch(/\(n\.at, n\.id\) > \(a\.at, a\.id\)/);
    expect(PRUNE_AUDIT_LOG_SQL).toMatch(/ORDER BY a\.at, a\.id/);
    // dozor_system bypasses row level security: without a company id nothing runs
    for (const org of ['', 'not-an-id', null, undefined] as unknown as string[]) {
      const none = recorder(() => []);
      await expect(pruneAuditLog(none.query, org, cutoff, 500)).rejects.toThrow(RangeError);
      expect(none.calls).toHaveLength(0);
    }
  });

  it('the outbox (T-329) keeps pending rows, rows a pending delivery reads as its parent, and children of a pending parent', () => {
    expect(PRUNE_OUTBOX_SQL).toMatch(/WHERE o\.status <> 'pending' AND o\.created_at < \$1/);
    expect(PRUNE_OUTBOX_SQL).toMatch(/c\.payload->>'source' = 'delivery' AND c\.payload->>'parent' = o\.id::text\s+AND c\.status = 'pending'/);
    expect(PRUNE_OUTBOX_SQL).toMatch(/p\.status = 'pending'\s+AND p\.id = CASE WHEN o\.payload->>'parent' ~ '\^\[0-9\]\{1,18\}\$' THEN/);
    expect(PRUNE_OUTBOX_SQL).toMatch(/d\.status <> 'pending' AND d\.created_at < \$1/);
    expect(PRUNE_OUTBOX_SQL).toMatch(/ORDER BY o\.created_at, o\.org_id, o\.id/);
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

  const AUDIT_ID = '01900000-0000-7000-8000-0000000000ad';
  const newId = (): string => AUDIT_ID;

  it('purgeArchivedEnvStep calls an environment empty only when a read without a lock finds no value after a short step (T-330 review)', async () => {
    const env = '01900000-0000-7000-8000-0000000000e9';
    const answer = (values: number, deploys: number, left: boolean) => (sql: string): Row[] => {
      if (sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: env }];
      if (sql === PURGE_SECRET_VALUES_SQL) return Array.from({ length: values }, () => ({ deleted: 1 }));
      if (sql === PURGE_DEPLOYS_SQL) return Array.from({ length: deploys }, () => ({ deleted: 1 }));
      if (sql === ARCHIVED_ENV_VALUES_LEFT_SQL) return left ? [{ found: 1 }] : [];
      return [{ id: AUDIT_ID }];
    };
    const skipped = recorder(answer(1, 0, true));
    expect(await purgeArchivedEnvStep(skipped.query, ORG, env, cutoff, 10, newId)).toEqual({ secretValues: 1, deploys: 0, empty: false, full: false });
    expect(skipped.calls.map((c) => c.sql)).toEqual([
      LOCK_ARCHIVED_ENV_SQL,
      PURGE_SECRET_VALUES_SQL,
      PURGE_DEPLOYS_SQL,
      LOCK_COMPANY_SQL,
      AUDIT_PURGE_SQL,
      ARCHIVED_ENV_VALUES_LEFT_SQL,
    ]);
    expect(skipped.calls[5]?.values).toEqual([ORG, env]);
    // the check takes no lock, so a held value is seen; it looks at the deploys too (T-329)
    expect(ARCHIVED_ENV_VALUES_LEFT_SQL).not.toMatch(/FOR |SKIP/);
    expect(ARCHIVED_ENV_VALUES_LEFT_SQL).toMatch(/FROM deploys WHERE org_id = \$1 AND env_id = \$2/);
    const empty = recorder(answer(0, 0, false));
    expect(await purgeArchivedEnvStep(empty.query, ORG, env, cutoff, 10, newId)).toEqual({ secretValues: 0, deploys: 0, empty: true, full: false });
    // nothing deleted: no audit row
    expect(empty.calls.map((c) => c.sql)).toEqual([LOCK_ARCHIVED_ENV_SQL, PURGE_SECRET_VALUES_SQL, PURGE_DEPLOYS_SQL, ARCHIVED_ENV_VALUES_LEFT_SQL]);
    // full in either table: go on, no read of what is left
    for (const [values, deploys] of [[10, 0], [0, 10], [10, 10]] as const) {
      const full = recorder(answer(values, deploys, false));
      expect(await purgeArchivedEnvStep(full.query, ORG, env, cutoff, 10, newId)).toEqual({ secretValues: values, deploys, empty: false, full: true });
      expect(full.calls.map((c) => c.sql)).not.toContain(ARCHIVED_ENV_VALUES_LEFT_SQL);
    }
    // deploys left (one the first purge is deleting is still seen by the plain read): not empty
    expect(await purgeArchivedEnvStep(recorder(answer(0, 3, true)).query, ORG, env, cutoff, 10, newId)).toMatchObject({ empty: false, full: false });
    const gone = recorder(() => []);
    expect(await purgeArchivedEnvStep(gone.query, ORG, env, cutoff, 10, newId)).toBeNull();
    expect(gone.calls).toHaveLength(1);
  });

  it('a purge step that deleted something writes one audit row: actor and source system, the environment, the counts (T-329)', async () => {
    const env = '01900000-0000-7000-8000-0000000000e9';
    let written = true;
    const fake = recorder((sql) => {
      if (sql === LOCK_ARCHIVED_ENV_SQL) return [{ id: env }];
      if (sql === PURGE_SECRET_VALUES_SQL) return [{ deleted: 1 }, { deleted: 1 }];
      if (sql === PURGE_DEPLOYS_SQL) return [{ deleted: 1 }, { deleted: 1 }, { deleted: 1 }];
      if (sql === AUDIT_PURGE_SQL) return written ? [{ id: AUDIT_ID }] : [];
      return [];
    });
    expect(await purgeArchivedEnv(fake.query, ORG, env, cutoff, 10, newId)).toEqual({ secretValues: 2, deploys: 3 });
    const at = fake.calls.findIndex((c) => c.sql === AUDIT_PURGE_SQL);
    expect(fake.calls[at]?.values).toEqual([ORG, AUDIT_ID, env, 2, 3, 'janitor.archived_env_purge', 'system']);
    expect(fake.calls[at - 1]).toEqual({ sql: LOCK_COMPANY_SQL, values: [ORG] });
    expect(AUDIT_PURGE_SQL).toMatch(/'system', NULL, \$6, 'environment', \$3::uuid::text, \$3::uuid,/);
    // the deploys statement is bounded, in the order of the id, names the company and the environment, and re-checks both in the DELETE
    expect(fake.calls.find((c) => c.sql === PURGE_DEPLOYS_SQL)?.values).toEqual([ORG, env, 10]);
    expect(PURGE_DEPLOYS_SQL).toMatch(/WHERE org_id = \$1 AND env_id = \$2 ORDER BY id LIMIT \$3/);
    expect(PURGE_DEPLOYS_SQL).toMatch(/WHERE d\.org_id = \$1 AND d\.id = t\.id AND d\.env_id = \$2/);
    // an audit row that was not written rolls the step back
    written = false;
    await expect(purgeArchivedEnv(fake.query, ORG, env, cutoff, 10, newId)).rejects.toThrow(/audit row of the purge/);
  });

  it('pruneRounds refuses a keep below one', async () => {
    const fake = recorder(() => []);
    await expect(pruneRounds(fake.query, ORG, cutoff, 0, 10)).rejects.toThrow(RangeError);
    expect(fake.calls).toHaveLength(0);
  });

  it('purgeArchivedEnv deletes nothing when the environment is not archived long enough, restored, or held', async () => {
    const env = '01900000-0000-7000-8000-0000000000e9';
    const none = recorder(() => []);
    expect(await purgeArchivedEnv(none.query, ORG, env, cutoff, 10, newId)).toBeNull();
    expect(none.calls).toHaveLength(1);
    expect(none.calls[0]?.sql).toMatch(/FOR SHARE SKIP LOCKED/);
    const found = recorder((sql) => (sql.includes('FROM environments') ? [{ id: env }] : [{ deleted: 1 }]));
    expect(await purgeArchivedEnv(found.query, ORG, env, cutoff, 10, newId)).toEqual({ secretValues: 1, deploys: 1 });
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
    // T-329: the audit row says why: the age, not an orphan
    expect(fake.calls.find((c) => c.sql === AUDIT_CLOSINGS_SQL)?.values.slice(2)).toEqual(['max_open', 'janitor.incident_close', 'system']);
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
