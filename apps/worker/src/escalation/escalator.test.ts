import { type IncidentChange } from '@dozor/core/incidents';
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { EngineConflict } from '../incidents/conflict.ts';
import type { Logger } from '../logger.ts';
import { Escalator, lookupFor, timerProblem } from './escalator.ts';
import { type EscalationParams, escalationParamsProblem, INTERIM_ESCALATION_PARAMS } from './params.ts';
import { type Call, CHECK, COPY, ENV, INCIDENT, incidentRow, MIN, ORG, scriptedQuery, SERVICE, T0, USER_A } from './testing.ts';

const ACTOR = '0190a1b2-c3d4-7e5f-8a9b-00000000bbb1';

interface Logged {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

function recordingLogger(): { logger: Logger; lines: Logged[] } {
  const lines: Logged[] = [];
  return {
    lines,
    logger: {
      info: (event, fields = {}) => lines.push({ level: 'info', event, fields }),
      warn: (event, fields = {}) => lines.push({ level: 'warn', event, fields }),
      error: (event, _error, fields = {}) => lines.push({ level: 'error', event, fields }),
    },
  };
}

interface Db {
  readonly row?: Row | null;
  readonly root?: Row | null;
  readonly updated?: number;
  readonly check?: Row;
  readonly windows?: Row[];
  readonly company?: boolean;
  /** The admins were paged about this incident already (its escalation_invalid note exists). */
  readonly noted?: boolean;
}

function db(o: Db = {}) {
  const row = o.row === undefined ? incidentRow() : o.row;
  return scriptedQuery([
    [/FROM orgs WHERE id = \$1 FOR KEY SHARE/, () => (o.company === false ? [] : [{ found: 1 }])],
    [/FOR NO KEY UPDATE/, () => (row === null ? [] : [row])],
    [/FROM incidents WHERE org_id = \$1 AND id = \$2$/, () => (o.root === undefined || o.root === null ? [] : [o.root])],
    [/FROM maintenance_windows/, () => o.windows ?? []],
    [/FROM checks c/, () => [o.check ?? { present: true, verdict: 'fail' }]],
    [/FROM incident_events WHERE org_id = \$1 AND incident_id = \$2 AND type = 'note'/, () => (o.noted === true ? [{ found: 1 }] : [])],
    // T-378: the UPDATE of a change carries its realtime row (WITH ch AS (UPDATE ...), rt AS (INSERT INTO outbox ...) SELECT ...)
    [/^(WITH ch AS \()?UPDATE incidents/, () => Array.from({ length: o.updated ?? 1 }, () => ({ id: INCIDENT }))],
    [/^INSERT INTO incident_events/, () => []],
    [/^INSERT INTO outbox/, () => []],
  ]);
}

const isRealtimeInsert = (c: Call): boolean => c.sql.startsWith('INSERT INTO outbox') && c.sql.includes("'realtime'");
/** The notify rows (the realtime rows of T-378 are read by realtimeOf). */
const outboxOf = (calls: readonly Call[]) =>
  calls
    .filter((c) => c.sql.startsWith('INSERT INTO outbox') && !isRealtimeInsert(c))
    .map((c) => JSON.parse(String(c.values[1])) as Record<string, unknown>);
const updateOf = (calls: readonly Call[]) => calls.find((c) => /^(WITH ch AS \()?UPDATE incidents/.test(c.sql));
const position = (calls: readonly Call[], prefix: string) => calls.findIndex((c) => c.sql.startsWith(prefix) || c.sql.startsWith(`WITH ch AS (${prefix}`));
/**
 * The realtime events written: the payload of the UPDATE of a change (its last value; the statement puts the stored number in) and the
 * rows written on their own (incident.event).
 */
const realtimeOf = (calls: readonly Call[]) =>
  calls.flatMap((c) => {
    if (c.sql.startsWith('WITH ch AS (UPDATE incidents')) return [JSON.parse(String(c.values.at(-1))) as { v: number; event: Record<string, unknown> }];
    if (isRealtimeInsert(c)) return [JSON.parse(String(c.values[1])) as { v: number; event: Record<string, unknown> }];
    return [];
  });

const escalator = (params: EscalationParams = INTERIM_ESCALATION_PARAMS, logger?: Logger) =>
  new Escalator({ params, ...(logger === undefined ? {} : { logger }), newId: () => '0190a1b2-c3d4-7e5f-8a9b-000000000e00' });

describe('interim escalation parameters', () => {
  it('are valid and follow Q-40 (manual escalation of an acknowledged incident) and the Q-85 (4) interim', () => {
    expect(escalationParamsProblem(INTERIM_ESCALATION_PARAMS)).toBeNull();
    expect(INTERIM_ESCALATION_PARAMS.escalate.manualWhenAcknowledged).toBe('allow');
    expect(INTERIM_ESCALATION_PARAMS.manualNeverTold).toBe('step_only');
  });

  it('refuses an unknown value instead of taking a default', () => {
    const bad = { ...INTERIM_ESCALATION_PARAMS, manualNeverTold: 'maybe' } as unknown as EscalationParams;
    expect(escalationParamsProblem(bad)).toBe('manualNeverTold');
    expect(() => new Escalator({ params: bad })).toThrow(/manualNeverTold/);
    const suppress = { ...INTERIM_ESCALATION_PARAMS, suppressWhen: undefined } as unknown as EscalationParams;
    expect(escalationParamsProblem(suppress)).toBe('suppressWhen');
  });
});

describe('timerProblem: the timer is the escalate_at column', () => {
  const change = (patch: IncidentChange['patch'], timers: IncidentChange['timers']) => ({ incidentId: 'i', patch, timers });

  it('accepts what core writes: schedule at escalate_at, a cancel that clears it, no timer at all', () => {
    expect(timerProblem(change({ escalateAt: 5 }, [{ kind: 'cancel', incidentId: 'i', name: 'escalate' }, { kind: 'schedule', incidentId: 'i', name: 'escalate', at: 5, index: 2 }]))).toBeNull();
    expect(timerProblem(change({ escalateAt: null }, [{ kind: 'cancel_all', incidentId: 'i' }]))).toBeNull();
    expect(timerProblem(change({}, []))).toBeNull();
  });

  it('refuses a command the column does not say', () => {
    expect(timerProblem(change({ escalateAt: 6 }, [{ kind: 'schedule', incidentId: 'i', name: 'escalate', at: 5, index: 2 }]))).toBe('timer differs from escalate_at');
    expect(timerProblem(change({ escalateAt: 5 }, [{ kind: 'cancel_all', incidentId: 'i' }]))).toBe('cancel keeps escalate_at');
    expect(timerProblem(change({}, [{ kind: 'cancel_all', incidentId: 'i' }]))).toBe('cancel keeps escalate_at');
    expect(timerProblem(change({ escalateAt: null }, [{ kind: 'cancel_all', incidentId: 'other' }]))).toBe('timer of another incident');
    const two = [1, 2].map((at) => ({ kind: 'schedule' as const, incidentId: 'i', name: 'escalate' as const, at, index: 2 }));
    expect(timerProblem(change({ escalateAt: 1 }, two))).toBe('several timers');
  });
});

describe('lookupFor', () => {
  it('gives the step with its waits, null past the end of the plan, and a field for a copy that cannot be used', () => {
    expect(lookupFor(COPY, 1, 0)).toEqual({ step: { index: 1, afterMs: 5 * MIN, gapMs: 5 * MIN } });
    expect(lookupFor(COPY, 2, 0)).toEqual({ step: { index: 2, afterMs: 5 * MIN, gapMs: null } });
    expect(lookupFor(COPY, 3, 0)).toEqual({ step: null });
    expect(lookupFor({}, 1, 0)).toEqual({ field: expect.stringMatching(/^policy\.invalid_policy\./) as unknown });
    expect(lookupFor(COPY, 1, 2)).toEqual({ field: 'policy.bad_state.planBase' });
    expect(lookupFor(COPY, Number.NaN, 0)).toEqual({ field: 'policy.bad_option.index' });
  });
});

describe('Escalator.fire (timer)', () => {
  it('takes the due step: escalated, level and the next timer in ONE conditional UPDATE, then the events, then the outbox row', async () => {
    const { query, calls } = db();
    const outcome = await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + 5 * MIN);
    expect(outcome).toEqual({ kind: 'sent', index: 1, sends: 'step', messages: 1 });
    const update = updateOf(calls);
    expect(update?.sql).toMatch(/^WITH ch AS \(UPDATE incidents SET escalated = \$\d+, escalation_level = \$\d+, escalate_at = \$\d+/);
    expect(update?.sql).toMatch(/status IS NOT DISTINCT FROM/);
    expect(update?.values).toEqual(expect.arrayContaining([true, 1, new Date(T0 + 10 * MIN)]));
    // escalated is set before anything is sent: the UPDATE comes before the outbox row (and both commit together).
    expect(position(calls, 'UPDATE incidents')).toBeLessThan(position(calls, 'INSERT INTO outbox'));
    expect(position(calls, 'INSERT INTO incident_events')).toBeLessThan(position(calls, 'INSERT INTO outbox'));
    expect(outboxOf(calls)).toEqual([
      { v: 1, source: 'incident', incidentId: INCIDENT, envId: expect.any(String) as unknown, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 1, planBase: 0 },
    ]);
  });

  it('a timer armed early (unknown policy at the opening) waits for last_step_at + the wait, never pages at once', async () => {
    const { query, calls } = db({ row: incidentRow({ escalate_at: new Date(T0 + MIN) }) });
    const outcome = await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + MIN);
    expect(outcome).toEqual({ kind: 'rearmed', reason: 'not_due', at: T0 + 5 * MIN });
    expect(updateOf(calls)?.values).toEqual(expect.arrayContaining([new Date(T0 + 5 * MIN)]));
    expect(outboxOf(calls)).toEqual([]);
  });

  it('a timer that is not due yet writes nothing', async () => {
    const { query, calls } = db();
    expect(await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + 4 * MIN)).toEqual({ kind: 'unchanged', reason: 'not_due' });
    expect(updateOf(calls)).toBeUndefined();
  });

  it('after a long outage pages ONE step and arms the next from now (no burst of the missed levels)', async () => {
    const { query, calls } = db();
    const now = T0 + 120 * MIN;
    expect(await escalator().fire({ query, orgId: ORG }, INCIDENT, now)).toMatchObject({ kind: 'sent', index: 1 });
    expect(updateOf(calls)?.values).toEqual(expect.arrayContaining([new Date(now + 5 * MIN)]));
    expect(outboxOf(calls)).toHaveLength(1);
  });

  it('the last step clears the timer; past the end the timer stops without a message', async () => {
    const last = db({ row: incidentRow({ escalation_level: 1, last_step_at: new Date(T0 + 5 * MIN), escalate_at: new Date(T0 + 10 * MIN) }) });
    expect(await escalator().fire({ query: last.query, orgId: ORG }, INCIDENT, T0 + 10 * MIN)).toMatchObject({ kind: 'sent', index: 2 });
    expect(updateOf(last.calls)?.values).toEqual(expect.arrayContaining([2, null]));
    expect(outboxOf(last.calls)).toEqual([expect.objectContaining({ audience: 'escalation', index: 2 })]);
    const end = db({ row: incidentRow({ escalation_level: 2, last_step_at: new Date(T0 + 10 * MIN), escalate_at: new Date(T0 + 10 * MIN) }) });
    expect(await escalator().fire({ query: end.query, orgId: ORG }, INCIDENT, T0 + 11 * MIN)).toEqual({ kind: 'stopped', reason: 'exhausted' });
    expect(outboxOf(end.calls)).toEqual([]);
  });

  it('an acknowledged or resolved incident, or one without a timer, is not looked up and changes nothing', async () => {
    for (const [over, reason] of [
      [{ status: 'acknowledged', acked_at: new Date(T0) }, 'acknowledged'],
      [{ status: 'resolved', resolved_at: new Date(T0) }, 'resolved'],
      [{ escalate_at: null }, 'not_scheduled'],
    ] as const) {
      const { query, calls } = db({ row: incidentRow({ ...over, escalation_policy_snapshot: {} }) });
      expect(await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({ kind: 'unchanged', reason });
      expect(updateOf(calls)).toBeUndefined();
    }
  });

  it('a row another transaction holds, or one that is gone, is skipped; so is a company that is gone', async () => {
    const gone = db({ row: null });
    expect(await escalator().fire({ query: gone.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({ kind: 'skipped' });
    expect(gone.calls.find((c) => c.sql.includes('FOR NO KEY UPDATE'))?.sql).toMatch(/SKIP LOCKED/);
    const company = db({ company: false });
    expect(await escalator().fire({ query: company.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({ kind: 'skipped' });
    expect(company.calls).toHaveLength(1);
    const notUuid = db();
    expect(await escalator().fire({ query: notUuid.query, orgId: ORG }, 'not-a-uuid', T0)).toEqual({ kind: 'skipped' });
  });

  it('a broken copy or row keeps the timer due, is logged at error level and pages the admins once (core item 12)', async () => {
    const { logger, lines } = recordingLogger();
    const copy = db({ row: incidentRow({ escalation_policy_snapshot: { policyId: 'p', levels: [] } }) });
    expect(await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query: copy.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({
      kind: 'invalid',
      field: expect.stringMatching(/^policy\.invalid_policy/) as unknown,
      paged: true,
    });
    expect(updateOf(copy.calls)).toBeUndefined();
    expect(outboxOf(copy.calls)).toEqual([
      { v: 1, source: 'incident', incidentId: INCIDENT, envId: expect.any(String) as unknown, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' },
    ]);
    const note = copy.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(note?.values).toEqual(expect.arrayContaining(['note', JSON.stringify({ kind: 'escalation_invalid', field: 'policy.invalid_policy.levels' })]));
    // Paged already: logged again, no second message.
    const again = db({ row: incidentRow({ escalation_policy_snapshot: { policyId: 'p', levels: [] } }), noted: true });
    expect(await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query: again.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({
      kind: 'invalid',
      paged: false,
    });
    expect(outboxOf(again.calls)).toEqual([]);
    expect(again.calls.some((c) => c.sql.startsWith('INSERT'))).toBe(false);
    const row = db({ row: incidentRow({ escalation_level: 'x', severity: 'major' }), noted: true });
    expect(await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query: row.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({
      kind: 'invalid',
      field: 'incident.severity',
      paged: false,
    });
    // A broken severity still pages, as critical.
    const severity = db({ row: incidentRow({ severity: 'major' }) });
    await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query: severity.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN);
    expect(outboxOf(severity.calls)).toEqual([expect.objectContaining({ severity: 'critical', audience: 'admins' })]);
    const nan = db({ row: incidentRow({ escalate_at: 'soon' }), noted: true });
    expect(await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query: nan.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({
      kind: 'invalid',
      field: 'incident.escalateAt',
      paged: false,
    });
    expect(lines.filter((l) => l.level === 'error').map((l) => l.event)).toEqual(Array.from({ length: 5 }, () => 'escalation.invalid'));
    expect(JSON.stringify(lines)).not.toMatch(new RegExp(USER_A));
  });

  it('escalation.invalid is logged once per incident by one escalator, not on every re-decision; another incident is logged; the answer stays the same', async () => {
    const { logger, lines } = recordingLogger();
    const shared = escalator(INTERIM_ESCALATION_PARAMS, logger);
    const broken = { escalation_policy_snapshot: { policyId: 'p', levels: [] } };
    for (let i = 0; i < 4; i += 1) {
      const copy = db({ row: incidentRow(broken), noted: true });
      expect(await shared.fire({ query: copy.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'invalid', paged: false });
    }
    const other = '0190a1b2-c3d4-7e5f-8a9b-000000000099';
    const second = db({ row: incidentRow(broken), noted: true });
    await shared.fire({ query: second.query, orgId: ORG }, other, T0 + 5 * MIN);
    const errors = lines.filter((l) => l.level === 'error');
    expect(errors.map((l) => l.fields['incidentId'])).toEqual([INCIDENT, other]);
  });

  it('zero rows updated is a conflict (reload and decide again), never "sent"', async () => {
    const { query, calls } = db({ updated: 0 });
    await expect(escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).rejects.toBeInstanceOf(EngineConflict);
    expect(outboxOf(calls)).toEqual([]);
  });

  it('waits while the root incident still carries the alarm, and while a window mutes it', async () => {
    const root = incidentRow({ id: '0190a1b2-c3d4-7e5f-8a9b-0000000000d2', root_check_id: '0190a1b2-c3d4-7e5f-8a9b-0000000000c2' });
    const grouped = db({ row: incidentRow({ grouped_into: root['id'] }), root });
    expect(await escalator().fire({ query: grouped.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'rearmed', reason: 'grouped' });
    expect(outboxOf(grouped.calls)).toEqual([]);
    const windows = [{ starts_at: new Date(T0), ends_at: new Date(T0 + 60 * MIN), service_ids: [SERVICE] }];
    const muted = db({ windows });
    expect(await escalator().fire({ query: muted.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toEqual({ kind: 'rearmed', reason: 'window', at: T0 + 6 * MIN });
  });

  it('reads the state of its check (deleted, no data) and passes it to core', async () => {
    const mute: EscalationParams = { ...INTERIM_ESCALATION_PARAMS, escalate: { ...INTERIM_ESCALATION_PARAMS.escalate, whileDeletedCheck: 'mute', whileNoData: 'mute' } };
    const deleted = db({ check: { present: false, verdict: null } });
    expect(await escalator(mute).fire({ query: deleted.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'rearmed', reason: 'deleted_check' });
    expect(deleted.calls.find((c) => c.sql.includes('FROM checks c'))?.values).toEqual([ORG, CHECK, expect.any(String)]);
    const blind = db({ check: { present: true, verdict: 'blind' } });
    expect(await escalator(mute).fire({ query: blind.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'rearmed', reason: 'no_data' });
    // The interim keeps escalating.
    const kept = db({ check: { present: false, verdict: 'blind' } });
    expect(await escalator().fire({ query: kept.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'sent' });
  });

  it('a lifted incident nobody was told about sends step 0 first (first_notice, audience step0), not the step targets', async () => {
    const { query, calls } = db({ row: incidentRow({ last_step_at: null, last_notified_at: null, escalate_at: new Date(T0) }) });
    expect(await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + MIN)).toEqual({ kind: 'sent', index: 0, sends: 'first_notice', messages: 1 });
    expect(outboxOf(calls)).toEqual([expect.objectContaining({ reason: 'first_notice', audience: 'step0' })]);
  });
});

describe('Escalator.manual (a person)', () => {
  it('escalates at once, also an acknowledged incident and before the due time (Q-40), without re-arming its timer', async () => {
    const { query, calls } = db({ row: incidentRow({ status: 'acknowledged', acked_at: new Date(T0), escalate_at: null }) });
    expect(await escalator().manual({ query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN)).toEqual({
      kind: 'escalated',
      index: 1,
      restart: false,
      firstNotice: false,
      messages: 1,
    });
    expect(updateOf(calls)?.values).toEqual(expect.arrayContaining([true, 1, null]));
    expect(calls.find((c) => c.sql.includes('FOR NO KEY UPDATE'))?.sql).not.toMatch(/SKIP LOCKED/);
    const events = calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(events?.values).toEqual(expect.arrayContaining(['escalated', ACTOR]));
  });

  it('expectLevel makes a press idempotent: another level by now sends nothing (already_applied)', async () => {
    const seen = db();
    expect(await escalator().manual({ query: seen.query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN, { expectLevel: 0 })).toMatchObject({
      kind: 'escalated',
      index: 1,
    });
    // The same press again (retry, redelivered callback): the incident is at level 1 now.
    const moved = db({ row: incidentRow({ escalation_level: 1 }) });
    expect(await escalator().manual({ query: moved.query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN, { expectLevel: 0 })).toEqual({
      kind: 'unchanged',
      reason: 'already_applied',
    });
    expect(updateOf(moved.calls)).toBeUndefined();
    expect(outboxOf(moved.calls)).toEqual([]);
    for (const bad of [-1, 1.5, Number.NaN]) {
      const call = db();
      expect(await escalator().manual({ query: call.query, orgId: ORG }, INCIDENT, ACTOR, T0, { expectLevel: bad })).toEqual({ kind: 'invalid', field: 'expectLevel' });
      expect(call.calls).toHaveLength(0);
    }
  });

  it('a finished plan starts again from its first level and stores the new plan base (Q-56)', async () => {
    const { query, calls } = db({ row: incidentRow({ escalation_level: 2, escalate_at: null, last_step_at: new Date(T0 + 10 * MIN) }) });
    expect(await escalator().manual({ query, orgId: ORG }, INCIDENT, ACTOR, T0 + 30 * MIN)).toMatchObject({ kind: 'escalated', index: 3, restart: true });
    expect(updateOf(calls)?.sql).toMatch(/escalation_plan_base = \$\d+/);
    expect(outboxOf(calls)).toEqual([expect.objectContaining({ audience: 'escalation', index: 3 })]);
  });

  it('Q-85 (4) interim step_only: an incident nobody was told about gets the step only', async () => {
    const row = incidentRow({ last_step_at: null, last_notified_at: null, escalate_at: null, maintenance: true });
    const { query, calls } = db({ row });
    expect(await escalator().manual({ query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN)).toMatchObject({ kind: 'escalated', index: 1, firstNotice: false });
    expect(outboxOf(calls).map((m) => m['audience'])).toEqual(['escalation']);
  });

  it('Q-85 (4) first_notice_and_step: step 0 goes to its audience first, then the step, in the same transaction', async () => {
    const params: EscalationParams = { ...INTERIM_ESCALATION_PARAMS, manualNeverTold: 'first_notice_and_step' };
    const row = incidentRow({ last_step_at: null, last_notified_at: null, escalate_at: null, maintenance: true });
    const { query, calls } = db({ row });
    expect(await escalator(params).manual({ query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN)).toMatchObject({ kind: 'escalated', firstNotice: true, messages: 2 });
    expect(outboxOf(calls).map((m) => [m['reason'], m['audience']])).toEqual([
      ['first_notice', 'step0'],
      ['escalation', 'escalation'],
    ]);
    // An incident that was told already gets no step 0 again, whatever the parameter.
    const told = db();
    expect(await escalator(params).manual({ query: told.query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN)).toMatchObject({ firstNotice: false, messages: 1 });
  });

  it('refuses a resolved incident, reports a missing one, and changes nothing for a muted one when muting refuses', async () => {
    const resolved = db({ row: incidentRow({ status: 'resolved', resolved_at: new Date(T0) }) });
    expect(await escalator().manual({ query: resolved.query, orgId: ORG }, INCIDENT, ACTOR, T0)).toEqual({ kind: 'refused', code: 'illegal_transition' });
    expect(updateOf(resolved.calls)).toBeUndefined();
    const gone = db({ row: null });
    expect(await escalator().manual({ query: gone.query, orgId: ORG }, INCIDENT, ACTOR, T0)).toEqual({ kind: 'not_found' });
    const refuse: EscalationParams = { ...INTERIM_ESCALATION_PARAMS, escalate: { ...INTERIM_ESCALATION_PARAMS.escalate, manualWhileMuted: 'refuse' } };
    const muted = db({ row: incidentRow({ maintenance: true, escalate_at: null }) });
    expect(await escalator(refuse).manual({ query: muted.query, orgId: ORG }, INCIDENT, ACTOR, T0)).toEqual({ kind: 'unchanged', reason: 'muted' });
    expect(updateOf(muted.calls)).toBeUndefined();
  });

  it('an empty actor is invalid input; a broken copy is invalid; nothing is written', async () => {
    const actor = db();
    expect(await escalator().manual({ query: actor.query, orgId: ORG }, INCIDENT, '', T0)).toEqual({ kind: 'invalid', field: 'trigger.actorId' });
    const copy = db({ row: incidentRow({ escalation_policy_snapshot: null }) });
    expect(await escalator().manual({ query: copy.query, orgId: ORG }, INCIDENT, ACTOR, T0)).toMatchObject({ kind: 'invalid' });
    expect([...actor.calls, ...copy.calls].some((c) => c.sql.startsWith('UPDATE') || c.sql.startsWith('WITH') || c.sql.startsWith('INSERT'))).toBe(false);
  });
});

describe('realtime events of the escalation (T-378)', () => {
  const at = (ms: number): string => new Date(ms).toISOString();
  const event = (type: string, ms: number, status = 'triggered') => ({
    v: 1,
    event: { type, org_id: ORG, env_id: ENV, at: at(ms), data: { incident_id: INCIDENT, number: Number.MAX_SAFE_INTEGER, status, severity: 'critical' } },
  });

  it('a step sent by the timer: ONE incident.escalated in the statement of its UPDATE, with the stored number put in by the statement', async () => {
    const { query, calls } = db();
    expect(await escalator().fire({ query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'sent', index: 1 });
    expect(realtimeOf(calls)).toEqual([event('incident.escalated', T0 + 5 * MIN)]);
    const update = updateOf(calls);
    // inserted only with a matched UPDATE (it selects from its RETURNING) and with the number of that row
    expect(update?.sql).toMatch(/\), rt AS \(INSERT INTO outbox \(org_id, kind, payload\)\s+SELECT \$1, 'realtime', jsonb_set\(\$\d+::jsonb, '\{event,data,number\}', to_jsonb\(i\.number\)\) FROM ch JOIN incidents i ON i\.org_id = \$1 AND i\.id = ch\.id\) SELECT ch\.id FROM ch$/);
    // no statement of its own: the transaction keeps its round trips
    expect(calls.filter(isRealtimeInsert)).toEqual([]);
  });

  it('a rearm and a stop change escalate_at, which the panel shows: incident.updated; nothing written, nothing sent', async () => {
    const early = db({ row: incidentRow({ escalate_at: new Date(T0 + MIN) }) });
    expect(await escalator().fire({ query: early.query, orgId: ORG }, INCIDENT, T0 + MIN)).toMatchObject({ kind: 'rearmed' });
    expect(realtimeOf(early.calls)).toEqual([event('incident.updated', T0 + MIN)]);
    const end = db({ row: incidentRow({ escalation_level: 2, last_step_at: new Date(T0 + 10 * MIN), escalate_at: new Date(T0 + 10 * MIN) }) });
    expect(await escalator().fire({ query: end.query, orgId: ORG }, INCIDENT, T0 + 11 * MIN)).toEqual({ kind: 'stopped', reason: 'exhausted' });
    expect(realtimeOf(end.calls)).toEqual([event('incident.updated', T0 + 11 * MIN)]);
    for (const quiet of [db(), db({ row: null }), db({ row: incidentRow({ status: 'acknowledged', acked_at: new Date(T0) }) })]) {
      await escalator().fire({ query: quiet.query, orgId: ORG }, INCIDENT, T0 + 4 * MIN);
      expect(realtimeOf(quiet.calls)).toEqual([]);
    }
  });

  it('a person escalates an acknowledged incident: incident.escalated with the status as stored after the change', async () => {
    const { query, calls } = db({ row: incidentRow({ status: 'acknowledged', acked_at: new Date(T0), escalate_at: null }) });
    expect(await escalator().manual({ query, orgId: ORG }, INCIDENT, ACTOR, T0 + MIN)).toMatchObject({ kind: 'escalated' });
    expect(realtimeOf(calls)).toEqual([event('incident.escalated', T0 + MIN, 'acknowledged')]);
  });

  it('the note to the admins about a broken timer reaches the panel once, as incident.event with the id of the note', async () => {
    const broken = { escalation_policy_snapshot: { policyId: 'p', levels: [] } };
    const first = db({ row: incidentRow(broken) });
    expect(await escalator().fire({ query: first.query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'invalid', paged: true });
    const note = first.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(note?.values).toContain('0190a1b2-c3d4-7e5f-8a9b-000000000e00');
    expect(realtimeOf(first.calls)).toEqual([
      {
        v: 1,
        event: {
          type: 'incident.event',
          org_id: ORG,
          env_id: ENV,
          at: at(T0 + 5 * MIN),
          data: { incident_id: INCIDENT, event_id: '0190a1b2-c3d4-7e5f-8a9b-000000000e00', event_type: 'note' },
        },
      },
    ]);
    // after the note (the realtime row is written last, in the same transaction)
    expect(first.calls.findIndex(isRealtimeInsert)).toBeGreaterThan(position(first.calls, 'INSERT INTO incident_events'));
    const again = db({ row: incidentRow(broken), noted: true });
    await escalator().fire({ query: again.query, orgId: ORG }, INCIDENT, T0 + 6 * MIN);
    expect(realtimeOf(again.calls)).toEqual([]);
  });

  it('an event the contract refuses is logged (code and type, never a value) and left out; the step still goes', async () => {
    const { logger, lines } = recordingLogger();
    const { query, calls } = db({ row: incidentRow({ env_id: 'not-an-environment' }) });
    expect(await escalator(INTERIM_ESCALATION_PARAMS, logger).fire({ query, orgId: ORG }, INCIDENT, T0 + 5 * MIN)).toMatchObject({ kind: 'sent', index: 1 });
    expect(updateOf(calls)?.sql).toMatch(/^UPDATE incidents /);
    expect(realtimeOf(calls)).toEqual([]);
    expect(outboxOf(calls)).toHaveLength(1);
    expect(lines).toEqual([{ level: 'error', event: 'realtime.event_refused', fields: { code: 'invalid', type: 'incident.escalated' } }]);
    expect(JSON.stringify(lines)).not.toContain('not-an-environment');
  });
});
