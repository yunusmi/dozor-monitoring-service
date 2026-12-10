// Shared vectors of the manual escalation: every case of apps/worker/src/escalation/escalator.test.ts "Escalator.manual (a person)"
// (and of params.test "interim escalation parameters") is repeated here against manualEscalate of the API with the same rows and the
// same expectations, so the two implementations cannot drift silently. The worker test each case mirrors is named in its comment.
// A change of either side must change both files.
import type { PolicySnapshot } from '@dozor/core/oncall';
import { acknowledge, resolve } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { applyAck, applyDecision, applyResolve, INTERIM_ACK_ON_RESOLVE } from './actions.ts';
import { CLOCK_SQL, INTERIM_MANUAL_PARAMS, type ManualParams, manualEscalate, manualParamsProblem, type Query } from './escalate.ts';
import { changeStatement, DECISION_AT_MAX, DECISION_AT_MIN, incidentView, notificationsOf, PLAN_BASE_MAX, type Row, toIncident } from './rows.ts';

// ---- the fixtures of apps/worker/src/escalation/testing.ts, value for value ----
const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const USER_A = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa1';
const USER_B = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa2';
const CHANNEL = '0190a1b2-c3d4-7e5f-8a9b-00000000cc01';
const ACTOR = '0190a1b2-c3d4-7e5f-8a9b-00000000bbb1';
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);
const MIN = 60_000;

const COPY: PolicySnapshot = {
  policyId: 'p-1',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: USER_A }] },
    { delayMin: 5, targets: [{ type: 'user', userId: USER_B }] },
    { delayMin: 0, targets: [{ type: 'channel', channelId: CHANNEL }] },
  ],
};

function incidentRow(over: Readonly<Record<string, unknown>> = {}): Row {
  return {
    id: INCIDENT,
    kind: 'check',
    env_id: ENV,
    root_check_id: CHECK,
    root_service_id: SERVICE,
    agent_id: null,
    severity: 'critical',
    status: 'triggered',
    started_at: new Date(T0),
    acked_at: null,
    acked_by: null,
    resolved_at: null,
    escalated: false,
    escalation_level: 0,
    escalation_plan_base: 0,
    last_notified_at: new Date(T0),
    last_step_at: new Date(T0),
    last_alert_at: new Date(T0),
    escalate_at: new Date(T0 + 5 * MIN),
    escalation_waits: null,
    maintenance: false,
    grouped_into: null,
    opened_round_at: new Date(T0 - 30_000),
    closed_round_at: null,
    escalation_policy_snapshot: COPY,
    ...over,
  };
}

interface Call {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function scriptedQuery(handlers: readonly (readonly [RegExp, (values: readonly unknown[]) => Row[]])[]): { query: Query; calls: Call[] } {
  const calls: Call[] = [];
  const query: Query = (sql, values = []) => {
    calls.push({ sql, values });
    const found = handlers.find(([pattern]) => pattern.test(sql));
    if (found === undefined) return Promise.reject(new Error(`unexpected statement: ${sql.slice(0, 80)}`));
    return Promise.resolve(found[1](values));
  };
  return { query, calls };
}

interface Db {
  readonly row?: Row | null;
  readonly updated?: number;
  readonly windows?: Row[];
  readonly company?: boolean;
  /** What the clock statement answers (T-299); by default the instant `run` asks for. */
  readonly clock?: Row[];
}

function db(o: Db = {}) {
  const row = o.row === undefined ? incidentRow() : o.row;
  // The database clock of the decision: run() sets it to the instant of the case.
  let clockAt = T0 + MIN;
  const scripted = scriptedQuery([
    [/^SELECT date_trunc\('milliseconds', statement_timestamp\(\)\) AS now_at$/, () => o.clock ?? [{ now_at: new Date(clockAt) }]],
    [/FROM orgs WHERE id = \$1 FOR KEY SHARE/, () => (o.company === false ? [] : [{ found: 1 }])],
    [/FOR NO KEY UPDATE/, () => (row === null ? [] : [row])],
    [/FROM incidents WHERE org_id = \$1 AND id = \$2$/, () => []],
    [/FROM maintenance_windows/, () => o.windows ?? []],
    [/FROM checks c/, () => [{ present: true, verdict: 'fail' }]],
    [/FROM round_cursors/, () => [{ last_round_at: new Date(T0 + 2 * MIN) }]],
    [/^UPDATE incidents/, () => Array.from({ length: o.updated ?? 1 }, () => ({ id: INCIDENT }))],
    [/^INSERT INTO incident_events/, () => []],
    [/^INSERT INTO outbox/, () => []],
  ]);
  return { ...scripted, setClock: (at: number) => (clockAt = at) };
}

const outboxOf = (calls: readonly Call[]) => calls.filter((c) => c.sql.startsWith('INSERT INTO outbox')).map((c) => JSON.parse(String(c.values[1])) as Record<string, unknown>);
const updateOf = (calls: readonly Call[]) => calls.find((c) => c.sql.startsWith('UPDATE incidents'));
/** `now` is the database clock of the decision (T-299); the caller's `now` is passed a day off to show it is never read. */
const run = (d: ReturnType<typeof db>, actorId = ACTOR, now = T0 + MIN, extra: { expectLevel?: number; params?: ManualParams } = {}) => {
  d.setClock(now);
  return manualEscalate({
    query: d.query,
    orgId: ORG,
    incidentId: INCIDENT,
    actorId,
    now: now + 24 * 60 * MIN,
    params: extra.params ?? INTERIM_MANUAL_PARAMS,
    newId: () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee01',
    ...(extra.expectLevel === undefined ? {} : { expectLevel: extra.expectLevel }),
  });
};

describe('interim parameters equal the worker (params.test "interim escalation parameters")', () => {
  it('are the INTERIM_ESCALATION_PARAMS values of T-051, field by field (DECISIONS 2026-12-05)', () => {
    expect(INTERIM_MANUAL_PARAMS).toEqual({
      escalate: {
        muteExistingDuringWindow: true,
        onWindowEnd: 'lift_and_notify',
        whileDeletedCheck: 'keep',
        whileNoData: 'keep',
        recheckMs: 60_000,
        manualWhenAcknowledged: 'allow',
        manualWhileMuted: 'allow',
      },
      suppressWhen: 'all_services',
      manualNeverTold: 'step_only',
    });
    expect(INTERIM_ACK_ON_RESOLVE).toBe('leave_null');
    expect(manualParamsProblem(INTERIM_MANUAL_PARAMS)).toBeNull();
  });

  it('refuses an unknown value instead of taking a default ("refuses an unknown value instead of taking a default")', async () => {
    const bad = { ...INTERIM_MANUAL_PARAMS, manualNeverTold: 'sometimes' } as unknown as ManualParams;
    expect(manualParamsProblem(bad)).toBe('manualNeverTold');
    expect(manualParamsProblem({ ...INTERIM_MANUAL_PARAMS, suppressWhen: 'x' } as unknown as ManualParams)).toBe('suppressWhen');
    const d = db();
    expect(await run(d, ACTOR, T0, { params: bad })).toEqual({ kind: 'invalid', field: 'params.manualNeverTold' });
    expect(d.calls).toHaveLength(0);
  });
});

describe('manual escalation, vectors of the worker "Escalator.manual (a person)"', () => {
  it('"escalates at once, also an acknowledged incident and before the due time (Q-40), without re-arming its timer"', async () => {
    const d = db({ row: incidentRow({ status: 'acknowledged', acked_at: new Date(T0), escalate_at: null }) });
    expect(await run(d)).toEqual({ kind: 'escalated', index: 1, restart: false, firstNotice: false, messages: 1 });
    expect(updateOf(d.calls)?.values).toEqual(expect.arrayContaining([true, 1, null]));
    expect(d.calls.find((c) => c.sql.includes('FOR NO KEY UPDATE'))?.sql).not.toMatch(/SKIP LOCKED/);
    const events = d.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(events?.values).toEqual(expect.arrayContaining(['escalated', ACTOR]));
    // The lock order of backend.md: the company (KEY SHARE) before the incident (NO KEY UPDATE), then the UPDATE, events, outbox. The
    // database clock (T-299) is read under the incident lock, before anything is decided.
    const order = ['FROM orgs WHERE id = $1 FOR KEY SHARE', 'FOR NO KEY UPDATE', CLOCK_SQL, 'UPDATE incidents', 'INSERT INTO incident_events', 'INSERT INTO outbox'].map((part) =>
      d.calls.findIndex((c) => c.sql.includes(part)),
    );
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] ?? -1)))).toBe(true);
    expect(outboxOf(d.calls)).toEqual([
      { v: 1, source: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 1, at: T0 + MIN, planBase: 0 },
    ]);
  });

  it('"expectLevel makes a press idempotent: another level by now sends nothing (already_applied)"', async () => {
    expect(await run(db(), ACTOR, T0 + MIN, { expectLevel: 0 })).toMatchObject({ kind: 'escalated', index: 1 });
    const moved = db({ row: incidentRow({ escalation_level: 1 }) });
    expect(await run(moved, ACTOR, T0 + MIN, { expectLevel: 0 })).toEqual({ kind: 'unchanged', reason: 'already_applied' });
    expect(updateOf(moved.calls)).toBeUndefined();
    expect(outboxOf(moved.calls)).toEqual([]);
    for (const bad of [-1, 1.5, Number.NaN]) {
      const call = db();
      expect(await run(call, ACTOR, T0, { expectLevel: bad })).toEqual({ kind: 'invalid', field: 'expectLevel' });
      expect(call.calls).toHaveLength(0);
    }
  });

  it('"a finished plan starts again from its first level and stores the new plan base (Q-56)"', async () => {
    const d = db({ row: incidentRow({ escalation_level: 2, escalate_at: null, last_step_at: new Date(T0 + 10 * MIN) }) });
    expect(await run(d, ACTOR, T0 + 30 * MIN)).toMatchObject({ kind: 'escalated', index: 3, restart: true });
    expect(updateOf(d.calls)?.sql).toMatch(/escalation_plan_base = \$\d+/);
    // The stamp carries the plan base after the decision (the restarted plan), the one stored by the same UPDATE.
    expect(updateOf(d.calls)?.values).toContain(3);
    expect(outboxOf(d.calls)).toEqual([expect.objectContaining({ audience: 'escalation', index: 3, planBase: 3, at: T0 + 30 * MIN })]);
  });

  it('"Q-85 (4) interim step_only: an incident nobody was told about gets the step only"', async () => {
    const d = db({ row: incidentRow({ last_step_at: null, last_notified_at: null, escalate_at: null, maintenance: true }) });
    expect(await run(d)).toMatchObject({ kind: 'escalated', index: 1, firstNotice: false });
    expect(outboxOf(d.calls).map((m) => m['audience'])).toEqual(['escalation']);
  });

  it('"Q-85 (4) first_notice_and_step: step 0 goes to its audience first, then the step, in the same transaction"', async () => {
    const params: ManualParams = { ...INTERIM_MANUAL_PARAMS, manualNeverTold: 'first_notice_and_step' };
    const d = db({ row: incidentRow({ last_step_at: null, last_notified_at: null, escalate_at: null, maintenance: true }) });
    expect(await run(d, ACTOR, T0 + MIN, { params })).toMatchObject({ kind: 'escalated', firstNotice: true, messages: 2 });
    expect(outboxOf(d.calls).map((m) => [m['reason'], m['audience'], m['index'], m['planBase'], m['at']])).toEqual([
      ['first_notice', 'step0', undefined, 0, T0 + MIN],
      ['escalation', 'escalation', 1, 0, T0 + MIN],
    ]);
    expect(await run(db(), ACTOR, T0 + MIN, { params })).toMatchObject({ firstNotice: false, messages: 1 });
  });

  it('"refuses a resolved incident, reports a missing one, and changes nothing for a muted one when muting refuses"', async () => {
    const resolved = db({ row: incidentRow({ status: 'resolved', resolved_at: new Date(T0) }) });
    expect(await run(resolved, ACTOR, T0)).toEqual({ kind: 'refused', code: 'illegal_transition' });
    expect(updateOf(resolved.calls)).toBeUndefined();
    expect(await run(db({ row: null }), ACTOR, T0)).toEqual({ kind: 'not_found' });
    expect(await run(db({ company: false }), ACTOR, T0)).toEqual({ kind: 'not_found' });
    const refuse: ManualParams = { ...INTERIM_MANUAL_PARAMS, escalate: { ...INTERIM_MANUAL_PARAMS.escalate, manualWhileMuted: 'refuse' } };
    const muted = db({ row: incidentRow({ maintenance: true, escalate_at: null }) });
    expect(await run(muted, ACTOR, T0, { params: refuse })).toEqual({ kind: 'unchanged', reason: 'muted' });
    expect(updateOf(muted.calls)).toBeUndefined();
  });

  it('"an empty actor is invalid input; a broken copy is invalid; nothing is written"', async () => {
    const actor = db();
    expect(await run(actor, '', T0)).toEqual({ kind: 'invalid', field: 'trigger.actorId' });
    const copy = db({ row: incidentRow({ escalation_policy_snapshot: null }) });
    expect(await run(copy, ACTOR, T0)).toMatchObject({ kind: 'invalid' });
    expect([...actor.calls, ...copy.calls].some((c) => c.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('T-299: the database clock decides (events, last_step_at, the next timer and the stamp), never the caller\'s now', async () => {
    const d = db();
    const at = T0 + 2 * MIN;
    expect(await run(d, ACTOR, at)).toMatchObject({ kind: 'escalated', index: 1 });
    const update = updateOf(d.calls);
    // last_step_at and the timer of level 2 (5 min after the step) at the clock of the database; the caller's now (a day later) nowhere.
    expect(update?.values).toEqual(expect.arrayContaining([new Date(at), new Date(at + 5 * MIN)]));
    const callerNow = at + 24 * 60 * MIN;
    expect(d.calls.flatMap((c) => c.values).some((v) => v instanceof Date && v.getTime() >= callerNow)).toBe(false);
    expect(outboxOf(d.calls)).toEqual([expect.objectContaining({ at, planBase: 0, index: 1 })]);
    expect(d.calls.filter((c) => c.sql === CLOCK_SQL)).toHaveLength(1);
  });

  it('T-299: a database without a clock rolls the request back before anything is written; an early answer reads no clock', async () => {
    for (const clock of [[], [{ now_at: null }], [{ now_at: '2026-12-05' }], [{ now_at: new Date(Number.NaN) }]]) {
      const d = db({ clock });
      await expect(run(d)).rejects.toThrow(/no clock/);
      expect(d.calls.some((c) => /^(UPDATE|INSERT)/.test(c.sql))).toBe(false);
    }
    const moved = db({ row: incidentRow({ escalation_level: 1 }) });
    expect(await run(moved, ACTOR, T0, { expectLevel: 0 })).toMatchObject({ kind: 'unchanged' });
    expect(moved.calls.some((c) => c.sql === CLOCK_SQL)).toBe(false);
  });

  it('T-299: a clock outside 2020..2100 still decides; the message goes without at (readable) and the drop is reported', async () => {
    const at = DECISION_AT_MAX + MIN;
    const d = db();
    d.setClock(at);
    const warned: unknown[] = [];
    const outcome = await manualEscalate({
      query: d.query,
      orgId: ORG,
      incidentId: INCIDENT,
      actorId: ACTOR,
      params: INTERIM_MANUAL_PARAMS,
      newId: () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee05',
      warn: (event, fields) => warned.push([event, fields]),
    });
    expect(outcome).toMatchObject({ kind: 'escalated', messages: 1 });
    const [message] = outboxOf(d.calls);
    expect(message).toMatchObject({ audience: 'escalation', index: 1, planBase: 0 });
    expect(message).not.toHaveProperty('at');
    expect(warned).toContainEqual(['escalation.unknown_notify_reason', { reason: `dropped at=${String(at)}` }]);
  });

  it('zero rows updated under the lock is a defect that rolls the request back, never "escalated"', async () => {
    await expect(run(db({ updated: 0 }))).rejects.toThrow(/changed under its lock/);
  });
});

describe('ack and resolve: ONE conditional UPDATE (T-051 README "Timers are rows")', () => {
  it('the ack sets status, acked_at, acked_by and escalate_at = NULL in the same statement, conditional on the status read', async () => {
    const d = db();
    expect(await applyAck(d.query, ORG, toIncident(incidentRow()), ACTOR, T0 + MIN, () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee02')).toEqual({ kind: 'changed' });
    const updates = d.calls.filter((c) => c.sql.startsWith('UPDATE incidents'));
    expect(updates).toHaveLength(1);
    expect(updates[0]?.sql).toBe(
      'UPDATE incidents SET status = $3, acked_at = $4, acked_by = $5, escalate_at = $6 WHERE org_id = $1 AND id = $2 AND status IS NOT DISTINCT FROM $7 RETURNING id',
    );
    expect(updates[0]?.values).toEqual([ORG, INCIDENT, 'acknowledged', new Date(T0 + MIN), ACTOR, null, 'triggered']);
    // The same statement the worker's integration helper `ack` writes: changeStatement of core acknowledge.
    const decision = acknowledge(toIncident(incidentRow()), { at: T0 + MIN, actorId: ACTOR });
    if (decision.kind !== 'changed') throw new Error('core acknowledges a triggered incident');
    expect(changeStatement(ORG, decision)).toEqual({ sql: updates[0]?.sql, values: updates[0]?.values });
    expect(outboxOf(d.calls)).toEqual([]);
  });

  it('a repeated ack writes nothing; an ack of a resolved incident is refused; a zero-row UPDATE throws', async () => {
    const again = db();
    expect(await applyAck(again.query, ORG, toIncident(incidentRow({ status: 'acknowledged', acked_at: new Date(T0) })), ACTOR, T0, () => 'x')).toEqual({ kind: 'unchanged' });
    expect(again.calls).toHaveLength(0);
    expect(await applyAck(db().query, ORG, toIncident(incidentRow({ status: 'resolved', resolved_at: new Date(T0) })), ACTOR, T0, () => 'x')).toEqual({ kind: 'refused' });
    await expect(applyAck(db({ updated: 0 }).query, ORG, toIncident(incidentRow()), ACTOR, T0, () => 'x')).rejects.toThrow(/changed under its lock/);
    expect(await applyAck(db().query, ORG, toIncident(incidentRow()), '', T0, () => 'x')).toEqual({ kind: 'invalid', field: 'actorId' });
  });

  it('a manual resolve closes at the round clock of its check, clears the timer, keeps acked_at empty (interim) and sends nothing', async () => {
    const d = db();
    expect(await applyResolve(d.query, ORG, toIncident(incidentRow()), ACTOR, T0 + 3 * MIN, () => 'x')).toEqual({ kind: 'changed' });
    const update = updateOf(d.calls);
    const expected = resolve(toIncident(incidentRow()), { at: T0 + 3 * MIN, actorId: ACTOR, reason: 'manual', ackOnResolve: 'leave_null', roundAt: T0 + 2 * MIN });
    if (expected.kind !== 'changed') throw new Error('core resolves a triggered incident');
    expect(update).toEqual(changeStatement(ORG, expected));
    expect(update?.sql).not.toMatch(/acked_at/);
    expect(outboxOf(d.calls)).toEqual([]);
    const again = db();
    expect(await applyResolve(again.query, ORG, toIncident(incidentRow({ status: 'resolved', resolved_at: new Date(T0) })), ACTOR, T0, () => 'x')).toEqual({ kind: 'unchanged' });
    expect(again.calls).toHaveLength(0);
  });
});

describe('rows', () => {
  it('notificationsOf keeps the escalation index and sends an unknown reason to the incident audience, reported', () => {
    const unknown: string[] = [];
    const out = notificationsOf(
      { incidentId: INCIDENT, envId: ENV, severity: 'warning', events: [
        { type: 'notified', at: T0, actorId: null, data: { reason: 'escalation', index: 2 } },
        { type: 'notified', at: T0, actorId: null, data: { reason: 'mystery' } },
        { type: 'note', at: T0, actorId: null, data: {} },
      ] },
      (r) => unknown.push(r),
    );
    expect(out.map((p) => [p.audience, p.index])).toEqual([['escalation', 2], ['incident', undefined]]);
    expect(unknown).toEqual(['mystery']);
  });

  const notified = (reason: string, data: Readonly<Record<string, unknown>> = {}, at = T0) => ({ type: 'notified' as const, at, actorId: null, data: { reason, ...data } });

  it('T-299: with a stamp, every message carries at; only step0 and an escalation with its index carry planBase', () => {
    const unknown: string[] = [];
    const out = notificationsOf(
      { incidentId: INCIDENT, envId: ENV, severity: 'critical', stamp: { planBase: 2, at: true }, events: [
        notified('opened'),
        notified('first_notice'),
        notified('maintenance_ended'),
        notified('escalation', { index: 3 }),
        notified('escalation'),
        notified('escalation', { index: '3' }),
        notified('repeat'),
        notified('severity_raised'),
        notified('critical_in_quiet_root'),
        notified('mystery'),
      ] },
      (r) => unknown.push(r),
    );
    expect(out.map((p) => [p.reason, p.audience, p.index, p.planBase, p.at])).toEqual([
      ['opened', 'step0', undefined, 2, T0],
      ['first_notice', 'step0', undefined, 2, T0],
      ['maintenance_ended', 'step0', undefined, 2, T0],
      ['escalation', 'escalation', 3, 2, T0],
      ['escalation', 'escalation', undefined, undefined, T0],
      ['escalation', 'escalation', undefined, undefined, T0],
      ['repeat', 'repeat', undefined, undefined, T0],
      ['severity_raised', 'incident', undefined, undefined, T0],
      ['critical_in_quiet_root', 'incident', undefined, undefined, T0],
      ['mystery', 'incident', undefined, undefined, T0],
    ]);
    expect(out.filter((p) => p.audience !== 'step0' && p.index === undefined).every((p) => !('planBase' in p))).toBe(true);
    expect(unknown).toEqual(['mystery']);
  });

  it('T-299: without a stamp (release.ts) or without at: true, nothing of the decision instant is written', () => {
    const events = [notified('first_notice'), notified('escalation', { index: 1 })];
    for (const p of notificationsOf({ incidentId: INCIDENT, envId: ENV, severity: 'critical', events })) {
      expect(p).not.toHaveProperty('at');
      expect(p).not.toHaveProperty('planBase');
    }
    const based = notificationsOf({ incidentId: INCIDENT, envId: ENV, severity: 'critical', events, stamp: { planBase: 1 } });
    expect(based.map((p) => [p.planBase, 'at' in p])).toEqual([[1, false], [1, false]]);
  });

  it('T-299: stamp values at the bounds are kept; outside them they are left out and reported (plan base once per change)', () => {
    const edge = notificationsOf({
      incidentId: INCIDENT,
      envId: ENV,
      severity: 'warning',
      stamp: { planBase: PLAN_BASE_MAX, at: true },
      events: [notified('opened', {}, DECISION_AT_MIN), notified('escalation', { index: 1 }, DECISION_AT_MAX)],
    });
    expect(edge.map((p) => [p.planBase, p.at])).toEqual([[PLAN_BASE_MAX, DECISION_AT_MIN], [PLAN_BASE_MAX, DECISION_AT_MAX]]);
    for (const planBase of [-1, PLAN_BASE_MAX + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const at of [DECISION_AT_MIN - 1, DECISION_AT_MAX + 1, T0 + 0.5, Number.NaN]) {
        const reported: string[] = [];
        const out = notificationsOf(
          { incidentId: INCIDENT, envId: ENV, severity: 'warning', stamp: { planBase, at: true }, events: [notified('opened', {}, at), notified('escalation', { index: 1 }, at), notified('repeat', {}, at)] },
          (r) => reported.push(r),
        );
        expect(out.some((p) => 'planBase' in p || 'at' in p)).toBe(false);
        expect(reported).toEqual([`dropped planBase=${String(planBase)}`, `dropped at=${String(at)}`, `dropped at=${String(at)}`, `dropped at=${String(at)}`]);
      }
    }
    // A plan base nobody reads (no step0, no indexed escalation) is not reported: it was never going to be written.
    const quiet: string[] = [];
    notificationsOf({ incidentId: INCIDENT, envId: ENV, severity: 'warning', stamp: { planBase: -1 }, events: [notified('repeat')] }, (r) => quiet.push(r));
    expect(quiet).toEqual([]);
  });

  it('incidentView answers the contract fields, instants as ISO, never the policy copy', () => {
    const view = incidentView({ ...incidentRow(), number: 7, title: 'gateway', policy_id: null, ai_summary: null });
    expect(view).toMatchObject({ id: INCIDENT, number: 7, started_at: new Date(T0).toISOString(), escalate_at: new Date(T0 + 5 * MIN).toISOString(), acked_at: null });
    expect(Object.keys(view)).not.toContain('escalation_policy_snapshot');
  });

  it('incidentView answers escalation_level, manual and has_postmortem (T-232); a row without the computed flags is false', () => {
    const base = { ...incidentRow(), number: 7, title: 'gateway', policy_id: null, ai_summary: null };
    expect(incidentView({ ...base, escalation_level: 2, manual: true, has_postmortem: true })).toMatchObject({ escalation_level: 2, manual: true, has_postmortem: true });
    expect(incidentView({ ...base, manual: false, has_postmortem: false })).toMatchObject({ manual: false, has_postmortem: false });
    expect(incidentView(base)).toMatchObject({ manual: false, has_postmortem: false });
  });
});

describe('review round 1', () => {
  it('an ack or resolve decision that wants a message throws instead of being dropped silently (no statement runs)', async () => {
    const decision = acknowledge(toIncident(incidentRow()), { at: T0, actorId: ACTOR });
    if (decision.kind !== 'changed') throw new Error('core acknowledges a triggered incident');
    const notified = { ...decision, events: [...decision.events, { type: 'notified' as const, at: T0, actorId: null, data: { reason: 'repeat' } }] };
    const d = db();
    await expect(applyDecision(d.query, ORG, notified, () => 'x')).rejects.toThrow(/wants a message/);
    await expect(applyDecision(d.query, ORG, { ...decision, notify: true }, () => 'x')).rejects.toThrow(/wants a message/);
    expect(d.calls).toHaveLength(0);
  });

  it('an ack for an API token: acked_by names the creator, the event names the token (Q-100 interim)', async () => {
    const TOKEN = '0190a1b2-c3d4-7e5f-8a9b-00000000cafe';
    const d = db();
    expect(await applyAck(d.query, ORG, toIncident(incidentRow()), ACTOR, T0, () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee03', TOKEN)).toEqual({ kind: 'changed' });
    expect(updateOf(d.calls)?.values).toContain(ACTOR);
    const events = d.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(events?.values).toContain(TOKEN);
    expect(events?.values).not.toContain(ACTOR);
  });

  it('eventsStatement is the worker text: no RETURNING', async () => {
    const d = db();
    await applyAck(d.query, ORG, toIncident(incidentRow()), ACTOR, T0, () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee04');
    expect(d.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'))?.sql).toBe(
      'INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $3, $2, $4, $5, $6::jsonb)',
    );
  });
});
