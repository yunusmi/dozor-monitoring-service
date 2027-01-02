import { canChange, objectView } from '@dozor/core/config';
import {
  acknowledge,
  decideMaintenanceLift,
  decideRepeatNotification,
  decideRound,
  type Incident,
  MAX_ROUND_SPAN_MS,
  resolve,
  type Round,
} from '@dozor/core/incidents';
import { DbError } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { ChangedObject } from '@dozor/core/config';
import { openingRefusal } from './access.ts';
import { asConflict, EngineConflict, retryOnConflict } from './conflict.ts';
import { about as engineAbout, selectedLocations, titleOf } from './engine.ts';
import { notificationsOf, recoveryOf } from './notifications.ts';
import { IncidentNotifySchema, PLAN_BASE_MAX } from '../notifier/core/payload.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';
import { readSnapshot } from '@dozor/core/oncall';
import { adminsCopy, chooseBinding, gapAfterStepZero, NO_GAP, openingPolicy, toCoreTarget } from './policy.ts';
import { agentOf, expectedLocations, roundDeadline, trimHistory } from './rounds.ts';
import { changeStatement, eventsStatement, toIncident } from './rows.ts';

const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const OTHER_ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e2';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const AGENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000a9';

/** The object of canChange / objectView for an incident, as the API builds it (access.ts says why). */
function incidentObject(
  incident: { readonly envId: string; readonly rootServiceId: string | null },
  serviceEnvIds: readonly string[],
): Extract<ChangedObject, { readonly kind: 'incident' }> {
  if (incident.rootServiceId === null) return { kind: 'incident', envIds: [incident.envId], service: 'none' };
  return { kind: 'incident', envIds: [incident.envId], serviceEnvIds };
}

function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: 'inc-1',
    kind: 'check',
    envId: ENV,
    rootCheckId: CHECK,
    rootServiceId: SERVICE,
    agentId: null,
    severity: 'critical',
    status: 'triggered',
    startedAt: 1_000_000,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: 1_000_000,
    lastStepAt: 1_000_000,
    lastAlertAt: 1_000_000,
    escalateAt: null,
    escalationWaits: null,
    maintenance: false,
    groupedInto: null,
    openedRoundAt: 990_000,
    closedRoundAt: null,
    ...over,
  };
}

const cloud = (location: string) => ({ location, source: 'cloud' as const, offline: false });
const round = (at: number, outcomes: Record<string, 'ok' | 'fail' | 'no_data'>, verdict: Round['verdict'] = null): Round => ({
  at,
  deadlineAt: at + 30_000,
  expected: Object.keys(outcomes).map(cloud),
  results: Object.entries(outcomes).map(([location, outcome]) => ({ location, outcome })),
  verdict,
});

describe('interim parameters', () => {
  const base = {
    at: 2_000_000,
    check: { id: CHECK, serviceId: SERVICE, envId: ENV, severity: 'critical' as const },
    quorum: { ...INTERIM_ENGINE_PARAMS.quorum, minLocations: 2 },
    flap: { n: 2, m: 3, window: INTERIM_ENGINE_PARAMS.flapWindow },
    cursor: { lastRoundAt: null, closedRoundAt: null },
    openIncidents: [],
    alerts: [],
    dependency: { kind: 'graph' as const, dependsOn: new Map<string, string[]>() },
    maintenanceWindows: [],
    newIncidentId: 'inc-new',
    escalation: NO_GAP,
    params: INTERIM_ENGINE_PARAMS.round,
  };

  it('are accepted by every core decision the engine calls', () => {
    const first = decideRound({ ...base, rounds: [round(1_000_000, { fra: 'fail', hel: 'fail' })] });
    expect(first).toMatchObject({ status: 'decided', outcome: { action: 'none', reason: 'flapping_not_tripped' } });
    const second = decideRound({
      ...base,
      rounds: [round(1_000_000, { fra: 'fail', hel: 'fail' }, 'fail'), round(1_030_000, { fra: 'fail', hel: 'fail' })],
      cursor: { lastRoundAt: 1_000_000, closedRoundAt: null },
    });
    expect(second).toMatchObject({ status: 'decided', outcome: { action: 'open' } });
    const mute = { windows: [], serviceIds: [SERVICE], suppressWhen: INTERIM_ENGINE_PARAMS.suppressWhen };
    const repeat = decideRepeatNotification(incident(), {
      at: 2_000_000,
      mute,
      root: null,
      checkDeleted: false,
      checkNoData: false,
      params: INTERIM_ENGINE_PARAMS.repeat,
    });
    expect(repeat.status).toBe('notify');
    const lift = decideMaintenanceLift({
      at: 2_000_000,
      incident: incident({ maintenance: true, lastNotifiedAt: null, lastStepAt: null }),
      stillFailing: true,
      mute,
      escalation: { kind: 'none' },
      params: INTERIM_ENGINE_PARAMS.lift,
    });
    expect(lift.kind).toBe('changed');
  });

  it('never confirm a failure with fewer locations than min_locations (block, reported as misconfigured)', () => {
    const d = decideRound({
      ...base,
      rounds: [round(1_000_000, { fra: 'fail' }, 'fail'), round(1_030_000, { fra: 'fail' })],
      cursor: { lastRoundAt: 1_000_000, closedRoundAt: null },
    });
    expect(d).toMatchObject({ status: 'decided', judged: { verdict: 'blind', misconfigured: true }, outcome: { action: 'none' } });
  });

  it('close on the first round that does not confirm the failure', () => {
    const d = decideRound({
      ...base,
      rounds: [round(1_000_000, { fra: 'fail', hel: 'fail' }, 'fail'), round(1_030_000, { fra: 'ok', hel: 'ok' })],
      cursor: { lastRoundAt: 1_000_000, closedRoundAt: null },
      openIncidents: [incident()],
    });
    expect(d).toMatchObject({ status: 'decided', outcome: { action: 'close', notifyRecovery: true } });
  });
});

describe('rows', () => {
  it('reads a row as core expects, a broken timestamp as NaN', () => {
    const row = {
      id: 'inc-1',
      kind: 'check',
      env_id: ENV,
      root_check_id: CHECK,
      root_service_id: SERVICE,
      agent_id: null,
      severity: 'warning',
      status: 'triggered',
      started_at: new Date(5),
      acked_at: null,
      acked_by: null,
      resolved_at: null,
      escalated: false,
      escalation_level: 0,
      escalation_plan_base: 2,
      last_notified_at: 'not a date',
      last_step_at: null,
      last_alert_at: new Date(7),
      escalate_at: null,
      escalation_waits: null,
      maintenance: false,
      grouped_into: null,
      opened_round_at: new Date(3),
      closed_round_at: null,
    };
    const i = toIncident(row);
    expect(i).toMatchObject({ startedAt: 5, planBase: 2, lastAlertAt: 7, openedRoundAt: 3, severity: 'warning' });
    expect(i.lastNotifiedAt).toBeNaN();
  });

  it('writes a decision as ONE conditional update on the values it was made against', () => {
    const change = resolve(incident(), { at: 3_000_000, actorId: null, reason: 'auto', ackOnResolve: 'leave_null', roundAt: 2_990_000 });
    if (change.kind !== 'changed') throw new Error('expected a change');
    const { sql, values } = changeStatement('org-1', change);
    expect(sql).toBe(
      'UPDATE incidents SET status = $3, resolved_at = $4, escalate_at = $5, closed_round_at = $6 ' +
        'WHERE org_id = $1 AND id = $2 AND status IS NOT DISTINCT FROM $7 RETURNING id',
    );
    expect(values).toEqual(['org-1', 'inc-1', 'resolved', new Date(3_000_000), null, new Date(2_990_000), 'triggered']);
  });

  it('compares null expectations with IS NOT DISTINCT FROM', () => {
    const ack = acknowledge(incident({ status: 'triggered' }), { at: 9, actorId: 'u1' });
    if (ack.kind !== 'changed') throw new Error('expected a change');
    const { sql } = changeStatement('org-1', { ...ack, expect: { ...ack.expect, groupedInto: null } });
    expect(sql).toContain('grouped_into IS NOT DISTINCT FROM');
  });

  it('inserts all events of a decision in one statement', () => {
    let n = 0;
    const statement = eventsStatement(
      'org-1',
      'inc-1',
      [
        { type: 'opened', at: 1, actorId: null, data: { checkId: CHECK } },
        { type: 'notified', at: 1, actorId: null, data: { reason: 'opened' } },
      ],
      () => `ev-${++n}`,
    );
    expect(statement?.sql).toBe(
      'INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ' +
        '($1, $3, $2, $4, $5, $6::jsonb), ($1, $7, $2, $8, $9, $10::jsonb)',
    );
    expect(statement?.values).toEqual(['org-1', 'inc-1', 'ev-1', 'opened', null, `{"checkId":"${CHECK}"}`, 'ev-2', 'notified', null, '{"reason":"opened"}']);
    expect(eventsStatement('org-1', 'inc-1', [], () => 'x')).toBeNull();
  });
});

describe('notifications', () => {
  const about = (reason: string, data: Record<string, string | number> = {}) => ({
    incidentId: 'inc-1',
    envId: ENV,
    severity: 'critical' as const,
    events: [
      { type: 'note' as const, at: 1, actorId: null, data: { kind: 'released' } },
      { type: 'notified' as const, at: 1, actorId: null, data: { reason, ...data } },
    ],
  });

  it('sends one message per notified event, by its reason', () => {
    expect(notificationsOf(about('opened')).map((n) => n.audience)).toEqual(['step0']);
    expect(notificationsOf(about('maintenance_ended'))[0]?.audience).toBe('step0');
    expect(notificationsOf(about('repeat'))[0]?.audience).toBe('repeat');
    expect(notificationsOf(about('critical_in_quiet_root'))[0]?.audience).toBe('incident');
    expect(notificationsOf(about('escalation', { index: 2 }))[0]).toMatchObject({ audience: 'escalation', index: 2 });
  });

  it('sends a first_notice to the audience of step 0, never along the repeat routes or to a step', () => {
    const [message] = notificationsOf(about('first_notice'));
    expect(message).toEqual({
      v: 1,
      source: 'incident',
      incidentId: 'inc-1',
      envId: ENV,
      severity: 'critical',
      reason: 'first_notice',
      audience: 'step0',
    });
  });

  it('sends nothing for a change without a notified event, and reports an unknown reason', () => {
    expect(notificationsOf({ ...about('opened'), events: [] })).toEqual([]);
    const unknown: string[] = [];
    expect(notificationsOf(about('surprise'), (r) => unknown.push(r))[0]?.audience).toBe('incident');
    expect(unknown).toEqual(['surprise']);
  });

  it('sends recovery only for a closure that wants one', () => {
    const closed = resolve(incident(), { at: 5, actorId: null, reason: 'auto', ackOnResolve: 'leave_null', roundAt: 4 });
    if (closed.kind !== 'changed') throw new Error('expected a change');
    const { incidentId, patch, expect: ex, events, timers } = closed;
    const base = { incidentId, incident: closed.incident, patch, expect: ex, events, timers };
    expect(recoveryOf({ ...base, notifyRecovery: true }, ENV, 'warning')).toMatchObject({ reason: 'recovery', audience: 'recovery' });
    expect(recoveryOf({ ...base, notifyRecovery: false }, ENV, 'warning')).toBeNull();
  });
});

describe('messages of the engine (T-212 stamp, T-279)', () => {
  const told = (reason: string, at: number, data: Record<string, string | number> = {}) =>
    ({ type: 'notified' as const, at, actorId: null, data: { reason, ...data } });

  it('carry the plan base of the row after the change, and never a decision instant (the engine clock is not the database clock)', () => {
    const at = Date.UTC(2026, 11, 10);
    const messages = notificationsOf(
      engineAbout(incident({ planBase: 2, escalationLevel: 3 }), [
        { type: 'note' as const, at, actorId: null, data: { kind: 'released' } },
        told('first_notice', at),
        told('escalation', at, { index: 3 }),
        told('repeat', at),
      ]),
    );
    expect(messages).toEqual([
      { v: 1, source: 'incident', incidentId: 'inc-1', envId: ENV, severity: 'critical', reason: 'first_notice', audience: 'step0', planBase: 2 },
      { v: 1, source: 'incident', incidentId: 'inc-1', envId: ENV, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 3, planBase: 2 },
      { v: 1, source: 'incident', incidentId: 'inc-1', envId: ENV, severity: 'critical', reason: 'repeat', audience: 'repeat' },
    ]);
    for (const message of messages) expect(message).not.toHaveProperty('at');
    expect(engineAbout(incident(), []).stamp).toEqual({ planBase: 0 });
  });

  it('an opening is stamped with the plan base of the new incident (0); a plan base out of bounds is left out, the row stays readable', () => {
    const id = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
    const [opening] = notificationsOf(engineAbout(incident({ id }), [told('opened', 1)]));
    expect(opening).toMatchObject({ audience: 'step0', planBase: 0 });
    expect(IncidentNotifySchema.safeParse(opening).success).toBe(true);
    const [highest] = notificationsOf(engineAbout(incident({ id, planBase: PLAN_BASE_MAX }), [told('opened', 1)]));
    expect(highest).toMatchObject({ planBase: PLAN_BASE_MAX });
    for (const planBase of [-1, 1.5, Number.NaN, PLAN_BASE_MAX + 1]) {
      const [message] = notificationsOf(engineAbout(incident({ id, planBase }), [told('opened', 1)]));
      expect(message).not.toHaveProperty('planBase');
      expect(IncidentNotifySchema.safeParse(message).success).toBe(true);
    }
  });

  it('a recovery message is not stamped', () => {
    const closed = resolve(incident({ planBase: 1, escalationLevel: 1 }), { at: 5, actorId: null, reason: 'auto', ackOnResolve: 'leave_null', roundAt: 4 });
    if (closed.kind !== 'changed') throw new Error('expected a change');
    const recovery = recoveryOf({ ...closed, notifyRecovery: true }, ENV, 'critical');
    expect(recovery).toEqual({ v: 1, source: 'incident', incidentId: 'inc-1', envId: ENV, severity: 'critical', reason: 'recovery', audience: 'recovery' });
  });
});

describe('policy of a new incident', () => {
  const svc = 'svc';
  it('takes the most specific binding, equal ones by policy id', () => {
    const bindings = [
      { policyId: 'p-any', serviceId: null, checkKind: null, severity: null },
      { policyId: 'p-kind', serviceId: null, checkKind: 'http', severity: null },
      { policyId: 'p-sev-b', serviceId: null, checkKind: null, severity: 'critical' },
      { policyId: 'p-sev-a', serviceId: null, checkKind: null, severity: 'critical' },
      { policyId: 'p-svc', serviceId: svc, checkKind: null, severity: null },
      { policyId: 'p-other', serviceId: 'other', checkKind: 'http', severity: 'critical' },
    ];
    expect(chooseBinding(bindings, { serviceId: svc, checkKind: 'http', severity: 'critical' })).toBe('p-svc');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'http', severity: 'critical' })).toBe('p-kind');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'critical' })).toBe('p-sev-a');
    expect(chooseBinding(bindings, { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBe('p-any');
    expect(chooseBinding([], { serviceId: 'x', checkKind: 'tcp', severity: 'warning' })).toBeNull();
  });

  it('reads stored targets; a schedule without a layer is its primary layer', () => {
    expect(toCoreTarget({ type: 'schedule', id: 's1' })).toEqual({ type: 'schedule', scheduleId: 's1', layer: 'primary' });
    expect(toCoreTarget({ type: 'schedule', id: 's1', layer: 'secondary' })).toMatchObject({ layer: 'secondary' });
    expect(toCoreTarget({ type: 'user', id: 'u1' })).toEqual({ type: 'user', userId: 'u1' });
    expect(toCoreTarget({ type: 'channel', id: 'c1' })).toEqual({ type: 'channel', channelId: 'c1' });
    expect(toCoreTarget({ type: 'schedule', id: 's1', layer: 'tertiary' })).toBeNull();
    expect(toCoreTarget({ type: 'user' })).toBeNull();
  });

  const rows = {
    id: 'pol-1',
    version: 3,
    repeatTimes: 0,
    repeatPauseMin: 15,
    steps: [
      { delayMin: 5, targets: [{ type: 'schedule', id: 'sch-1' }] },
      { delayMin: 0, targets: [{ type: 'user', id: 'u-1' }] },
    ],
  };

  it('copies the policy and arms the timer with the wait after step 0', () => {
    const p = openingPolicy(rows, []);
    expect(p.policyId).toBe('pol-1');
    expect(p.problem).toBeNull();
    expect(p.gap).toEqual({ kind: 'gap', ms: 5 * 60_000 });
    expect(readSnapshot(JSON.parse(JSON.stringify(p.snapshot)))).toMatchObject({ policyId: 'pol-1', version: 3, repeatPauseMin: 15 });
    expect(gapAfterStepZero(p.snapshot, 0, 'pol-1')).toEqual({ kind: 'gap', ms: 5 * 60_000 });
  });

  it('a one-step plan arms nothing; without a policy, or with one that cannot be copied, the admins get a readable copy', () => {
    expect(openingPolicy({ ...rows, steps: [rows.steps[0]!] }, []).gap).toEqual({ kind: 'none' });
    const none = openingPolicy(null, ['u-owner', 'u-admin']);
    expect(none).toMatchObject({ policyId: null, gap: { kind: 'none' }, problem: null });
    // core/oncall readSnapshot refuses a version below 1 (T-157) and an empty copy.
    expect(readSnapshot(JSON.parse(JSON.stringify(none.snapshot)))).toEqual({
      policyId: 'admins',
      version: 1,
      repeatTimes: 0,
      repeatPauseMin: 15,
      levels: [{ delayMin: 0, targets: [{ type: 'user', userId: 'u-owner' }, { type: 'user', userId: 'u-admin' }] }],
    });
    const broken = openingPolicy({ ...rows, steps: [{ delayMin: 5, targets: [{ type: 'pager', id: 'x' }] }] }, ['u-owner']);
    expect(broken).toMatchObject({ policyId: 'pol-1', snapshot: { policyId: 'admins', version: 1 }, gap: { kind: 'none' } });
    expect(broken.problem).toMatch(/^invalid_policy/);
    expect(adminsCopy(Array.from({ length: 30 }, (_, i) => `u${i}`)).levels[0]?.targets).toHaveLength(20);
  });

  it('reads the copy of an existing incident: empty without a policy is none, empty with one is unknown', () => {
    expect(gapAfterStepZero({}, 0, null)).toEqual({ kind: 'none' });
    expect(gapAfterStepZero({}, 0, 'pol-1')).toEqual({ kind: 'unknown' });
  });
});

describe('rounds', () => {
  it('expects every cloud location and agent of the check, offline agents as offline', () => {
    expect(agentOf(`agent:${AGENT}`)).toBe(AGENT);
    expect(agentOf('fra')).toBeNull();
    expect(expectedLocations(['fra', 'hel', 'fra', `agent:${AGENT}`, 'mars'], new Set([AGENT]))).toEqual([
      { location: 'fra', source: 'cloud', offline: false },
      { location: 'hel', source: 'cloud', offline: false },
      { location: `agent:${AGENT}`, source: 'agent', offline: true },
    ]);
    expect(expectedLocations([], new Set())).toEqual([]);
  });

  it('gives a round until the next slot plus the run and the write, never more than core allows', () => {
    expect(roundDeadline(1_000, 30, 5_000, 15_000)).toBe(1_000 + 30_000 + 5_000 + 15_000);
    expect(roundDeadline(1_000, 86_400, 600_000, 15_000)).toBe(1_000 + MAX_ROUND_SPAN_MS);
  });

  it('keeps the history back to max(n, m) rounds that are not blind', () => {
    const rounds = [
      round(1, { fra: 'ok' }, 'ok'),
      round(2, { fra: 'ok' }, 'ok'),
      round(3, { fra: 'fail' }, 'blind'),
      round(4, { fra: 'fail' }, 'fail'),
      round(5, { fra: 'fail' }),
    ];
    expect(trimHistory(rounds, 3, 100).map((r) => r.at)).toEqual([2, 3, 4, 5]);
    expect(trimHistory(rounds, 3, 2).map((r) => r.at)).toEqual([4, 5]);
  });
});

describe('access (T-017)', () => {
  const engineer = (envScope: readonly string[] | null) => ({ role: 'engineer', envScope });
  const companyEnvIds = [ENV, OTHER_ENV];
  const stored = incidentObject({ envId: ENV, rootServiceId: SERVICE }, [ENV, OTHER_ENV]);

  it('an incident of a service carries the environments of the service, an agent incident says it has none', () => {
    expect(stored).toEqual({ kind: 'incident', envIds: [ENV], serviceEnvIds: [ENV, OTHER_ENV] });
    expect(incidentObject({ envId: ENV, rootServiceId: null }, [OTHER_ENV])).toEqual({ kind: 'incident', envIds: [ENV], service: 'none' });
  });

  it('a stored incident is passed as itself before and after: a limited member changes it only in an environment of its scope', () => {
    const change = { before: stored, after: stored };
    expect(canChange(engineer([ENV]), 'incidents.ack', change, companyEnvIds)).toBe(true);
    expect(canChange(engineer([OTHER_ENV]), 'incidents.ack', change, companyEnvIds)).toBe(false);
    expect(canChange(engineer(null), 'incidents.resolve', change, companyEnvIds)).toBe(true);
    // `new` for a stored incident is not an update: refused.
    expect(canChange(engineer([ENV]), 'incidents.ack', { before: 'new', after: stored }, companyEnvIds)).toBe(false);
    expect(objectView(engineer([OTHER_ENV]), stored, companyEnvIds)).toEqual({ visible: false, envIds: [] });
    expect(objectView(engineer([ENV]), stored, companyEnvIds)).toEqual({ visible: true, envIds: [ENV] });
  });

  it('T1: an incident outside its service could never be changed by a limited member, so the engine never opens one', () => {
    const outside = incidentObject({ envId: OTHER_ENV, rootServiceId: SERVICE }, [ENV]);
    expect(canChange(engineer([OTHER_ENV]), 'incidents.create', { before: 'new', after: outside }, companyEnvIds)).toBe(false);
    expect(openingRefusal({ exists: true, archived: false, inService: false })).toBe('env_not_in_service');
    expect(openingRefusal({ exists: true, archived: true, inService: true })).toBe('env_archived');
    expect(openingRefusal({ exists: false, archived: false, inService: false })).toBe('env_missing');
    expect(openingRefusal({ exists: true, archived: false, inService: true })).toBeNull();
  });
});

describe('conflicts', () => {
  it('are zero-row updates, the unique open incident, alert rows, deadlocks and serialization failures; nothing else', () => {
    expect(asConflict(new EngineConflict('incident'))?.reason).toBe('incident');
    expect(asConflict(new DbError('unique_violation', { constraint: 'one_open_per_check' }))?.reason).toBe('one_open_per_check');
    expect(asConflict(new DbError('unique_violation', { constraint: 'incident_alerts_pkey' }))).not.toBeNull();
    expect(asConflict(new DbError('deadlock'))?.reason).toBe('deadlock');
    expect(asConflict(new DbError('serialization_failure'))).not.toBeNull();
    expect(asConflict(new DbError('unique_violation', { constraint: 'incidents_number_key' }))).toBeNull();
    expect(asConflict(new DbError('check_violation'))).toBeNull();
    expect(asConflict(new Error('x'))).toBeNull();
  });

  it('run the whole transaction again, at most five times', async () => {
    let calls = 0;
    await expect(
      retryOnConflict(() => {
        calls += 1;
        return calls < 3 ? Promise.reject(new EngineConflict('incident')) : Promise.resolve('done');
      }),
    ).resolves.toBe('done');
    expect(calls).toBe(3); // with a jittered pause between the attempts
    calls = 0;
    await expect(
      retryOnConflict(() => {
        calls += 1;
        return Promise.reject(new EngineConflict('incident'));
      }),
    ).rejects.toBeInstanceOf(EngineConflict);
    expect(calls).toBe(5);
    calls = 0;
    await expect(
      retryOnConflict(() => {
        calls += 1;
        return Promise.reject(new DbError('check_violation'));
      }),
    ).rejects.toBeInstanceOf(DbError);
    expect(calls).toBe(1);
  });
});

describe('selected locations of a round', () => {
  it('are the clouds, or clouds and agents when an agent counts as a location, or the agents of an agent-only check', () => {
    const r = round(1, { fra: 'ok', hel: 'ok' });
    const withAgent = { ...r, expected: [...r.expected, { location: `agent:${AGENT}`, source: 'agent' as const, offline: false }] };
    const params = (agentWithClouds: 'confirms_alone' | 'counts_as_location') => ({ quorum: { ...INTERIM_ENGINE_PARAMS.quorum, agentWithClouds } });
    expect(selectedLocations(withAgent, params('confirms_alone'))).toBe(2);
    expect(selectedLocations(withAgent, params('counts_as_location'))).toBe(3);
    expect(selectedLocations({ ...r, expected: withAgent.expected.slice(2) }, params('confirms_alone'))).toBe(1);
    expect(selectedLocations(undefined, params('confirms_alone'))).toBe(0);
  });
});

describe('title', () => {
  it('names the service and the kind, bounded', () => {
    expect(titleOf({ serviceName: 'Orders', kind: 'http' }, 'значение 57, ожидалось не больше 50')).toBe('Orders: значение 57, ожидалось не больше 50');
    expect(titleOf({ serviceName: 'Orders', kind: 'http' }, 'private text')).toBe('Orders · http');
    expect(titleOf({ serviceName: 'gateway', kind: 'http' })).toBe('gateway · http');
    expect([...titleOf({ serviceName: 'x'.repeat(400), kind: 'http' })]).toHaveLength(300);
  });
});
