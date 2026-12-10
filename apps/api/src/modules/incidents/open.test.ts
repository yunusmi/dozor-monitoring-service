// Shared vectors of a manual opening: for the same instant, environment, service, severity, new id and wait after step 0, the rows of
// POST /incidents are the rows of an opening of the incident engine (core decideRound `open`, applied by apps/worker/src/incidents/
// engine.ts and store.ts insertIncident), except what a check gives (root_check_id, opened_round_at, the data of `opened`). The
// statement text and the notify payloads are pinned against the worker's (pure.test.ts "rows" and "notifications"; integration
// "opens after flap_n of flap_m ..."). A change of either side must change both.
import { decideRound, type EscalationGap, type Round, type RoundParams } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { CLOCK_SQL, type Query } from './escalate.ts';
import { decideManualOpening, INTERIM_MANUAL_OPEN_PARAMS, insertStatement, type ManualOpeningInput, openManual } from './open.ts';
import { DECISION_AT_MAX, DECISION_AT_MIN, IncidentNotifySchema, outboxStatement, PLAN_BASE_MAX, type Row } from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const NEW_ID = '0190a1b2-c3d4-7e5f-8a9b-0000000000d9';
const ACTOR = '0190a1b2-c3d4-7e5f-8a9b-00000000bbb1';
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);
const MIN = 60_000;

/** The round parameters of the engine (apps/worker/src/incidents/params.ts INTERIM_ENGINE_PARAMS.round), value for value. */
const ENGINE_ROUND: RoundParams = {
  severityRaise: { mode: 'ignore' },
  ownVsGrouping: 'own_first',
  groupIntoMutedRoot: 'group',
  muteExistingDuringWindow: true,
  groupThroughHealthyService: true,
  unconfirmedCountsAs: 'ok',
  windowAfterClose: 'keep',
  recoveryForMaintenance: false,
  ackOnResolve: 'leave_null',
};

const cloud = (location: string) => ({ location, source: 'cloud' as const, offline: false });
const failing = (at: number, verdict: Round['verdict'] = null): Round => ({
  at,
  deadlineAt: at + 30_000,
  expected: [cloud('fra'), cloud('hel')],
  results: [
    { location: 'fra', outcome: 'fail' },
    { location: 'hel', outcome: 'fail' },
  ],
  verdict,
});

/** The engine's opening of CHECK in ENV at `at`, as decideRound decides it for the second failing round of 2 of 3. */
function engineOpening(at: number, gap: EscalationGap, inWindow = false) {
  const decision = decideRound({
    at,
    check: { id: CHECK, serviceId: SERVICE, envId: ENV, severity: 'critical' },
    rounds: [failing(at - 60_000, 'fail'), failing(at - 30_000)],
    quorum: { minLocations: 2, underProvisioned: 'block', agentWithClouds: 'confirms_alone', whenSilent: 'too_few_or_could_confirm' },
    flap: { n: 2, m: 3, window: 'lastM' },
    cursor: { lastRoundAt: at - 60_000, closedRoundAt: null },
    openIncidents: [],
    alerts: [],
    dependency: { kind: 'graph', dependsOn: new Map() },
    maintenanceWindows: inWindow ? [{ startsAt: at - MIN, endsAt: at + 60 * MIN, serviceIds: [SERVICE], suppressAlerts: true }] : [],
    newIncidentId: NEW_ID,
    escalation: gap,
    params: ENGINE_ROUND,
  });
  if (decision.status !== 'decided' || decision.outcome.action !== 'open') throw new Error(`the engine did not open: ${JSON.stringify(decision)}`);
  return decision.outcome;
}

const manual = (over: Partial<ManualOpeningInput> = {}) =>
  decideManualOpening({
    id: NEW_ID,
    at: T0,
    envId: ENV,
    serviceId: SERVICE,
    severity: 'critical',
    actorId: ACTOR,
    inWindow: false,
    gap: { kind: 'gap', ms: 5 * MIN },
    params: INTERIM_MANUAL_OPEN_PARAMS,
    ...over,
  });

describe('a manual opening is an opening of the engine', () => {
  for (const gap of [{ kind: 'gap', ms: 5 * MIN }, { kind: 'gap', ms: 0 }, { kind: 'none' }, { kind: 'unknown' }] as const) {
    it(`the same incident, events, timer and messages (gap ${JSON.stringify(gap)})`, () => {
      const engine = engineOpening(T0, gap);
      const mine = manual({ gap });
      // What a check gives and a manual incident has not.
      expect(mine.incident).toEqual({ ...engine.incident, rootCheckId: null, openedRoundAt: null });
      expect(mine.timers).toEqual(engine.timers);
      expect(mine.events.map((e) => [e.type, e.at])).toEqual(engine.events.map((e) => [e.type, e.at]));
      expect(mine.events[1]).toEqual(engine.events[1]);
      expect(mine.events[0]).toEqual({ type: 'opened', at: T0, actorId: ACTOR, data: { manual: true, serviceId: SERVICE, severity: 'critical', maintenance: false } });
      // The worker's integration test: one message, reason opened, the step-0 audience; stamped with the decision instant and the plan
      // base of the new incident (T-299, as the worker's agent offline sweep stamps its openings).
      expect(mine.payloads).toEqual([{ v: 1, source: 'incident', incidentId: NEW_ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0', at: T0, planBase: 0 }]);
      expect(mine.problem).toBeNull();
    });
  }

  it('escalate_at is now + the wait after step 0 (worker integration: slot + 5 min for a first level of 5 min)', () => {
    expect(manual().incident.escalateAt).toBe(T0 + 5 * MIN);
    expect(manual({ gap: { kind: 'none' } }).incident.escalateAt).toBeNull();
    // "unknown" (a policy that cannot be read): armed for now, the timer path asks again (core types.ts EscalationGap).
    expect(manual({ gap: { kind: 'unknown' } }).incident.escalateAt).toBe(T0);
  });

  it('a broken gap is armed for now and reported, as the engine does', () => {
    const broken = manual({ gap: { kind: 'gap', ms: Number.NaN } });
    expect(broken.incident.escalateAt).toBe(T0);
    expect(broken.problem).toBe('escalation gap');
  });

  it('T-299: a decision instant outside 2020..2100 opens the same incident; the message goes without at and the drop is reported', () => {
    for (const at of [DECISION_AT_MIN - 1, DECISION_AT_MAX + 1]) {
      const mine = manual({ at });
      expect(mine.payloads).toEqual([{ v: 1, source: 'incident', incidentId: NEW_ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0', planBase: 0 }]);
      expect(mine.problem).toBe(`dropped at=${String(at)}`);
      expect(mine.incident.startedAt).toBe(at);
    }
    // With a broken gap too: both are reported.
    expect(manual({ at: DECISION_AT_MAX + 1, gap: { kind: 'gap', ms: Number.NaN } }).problem).toBe(`escalation gap; dropped at=${String(DECISION_AT_MAX + 1)}`);
    expect(manual({ at: DECISION_AT_MAX }).payloads[0]?.at).toBe(DECISION_AT_MAX);
    expect(manual({ at: DECISION_AT_MIN }).payloads[0]?.at).toBe(DECISION_AT_MIN);
  });

  it('under the label (whileMuted = label) it is the engine opening in a window: nobody told, nothing armed', () => {
    const engine = engineOpening(T0, { kind: 'gap', ms: 5 * MIN }, true);
    const mine = manual({ inWindow: true, params: { ...INTERIM_MANUAL_OPEN_PARAMS, whileMuted: 'label' } });
    expect(mine.incident).toEqual({ ...engine.incident, rootCheckId: null, openedRoundAt: null });
    expect(mine.timers).toEqual(engine.timers);
    expect(mine.events.map((e) => e.type)).toEqual(['opened']);
    expect(mine.payloads).toEqual([]);
  });

  it('INTERIM whileMuted = notify: a person opening it in a window pages step 0 at once (open question, reported)', () => {
    expect(INTERIM_MANUAL_OPEN_PARAMS).toEqual({ whileMuted: 'notify', checkKind: null });
    const mine = manual({ inWindow: true });
    expect(mine.incident).toMatchObject({ maintenance: false, lastNotifiedAt: T0, lastStepAt: T0, escalateAt: T0 + 5 * MIN });
    expect(mine.payloads.map((p) => p.audience)).toEqual(['step0']);
    // Outside a window both parameters open the same incident.
    expect(manual({ params: { ...INTERIM_MANUAL_OPEN_PARAMS, whileMuted: 'label' } })).toEqual(manual());
  });

  it('an incident without a service: no service in the row or the event', () => {
    const mine = manual({ serviceId: null, severity: 'warning' });
    expect(mine.incident).toMatchObject({ rootServiceId: null, rootCheckId: null, kind: 'check', agentId: null, severity: 'warning' });
    expect(mine.events[0]?.data).toEqual({ manual: true, serviceId: null, severity: 'warning', maintenance: false });
  });
});

describe('statements', () => {
  it('insert: the worker store statement, the number max + 1 of the company', () => {
    const { incident } = manual();
    const statement = insertStatement(ORG, incident, 'Checkout down', { policyId: null, snapshot: { policyId: 'admins', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [] } });
    expect(statement.sql.replace(/\s+/g, ' ')).toBe(
      'INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, title, ' +
        'started_at, acked_at, acked_by, resolved_at, escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at, ' +
        'last_alert_at, policy_id, escalate_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at, ' +
        'escalation_policy_snapshot) VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, $4, $5, ' +
        '$6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb) RETURNING number',
    );
    expect(statement.values).toEqual([
      ORG,
      NEW_ID,
      'check',
      ENV,
      null,
      SERVICE,
      null,
      'critical',
      'triggered',
      'Checkout down',
      new Date(T0),
      null,
      null,
      null,
      false,
      0,
      0,
      new Date(T0),
      new Date(T0),
      new Date(T0),
      null,
      new Date(T0 + 5 * MIN),
      null,
      false,
      null,
      null,
      null,
      '{"policyId":"admins","version":1,"repeatTimes":0,"repeatPauseMin":15,"levels":[]}',
    ]);
  });

  it('outbox: the payload goes through the notifier schema (a copy of IncidentNotifySchema), a broken one is refused', () => {
    const payload = { v: 1, source: 'incident', incidentId: NEW_ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' } as const;
    expect(outboxStatement(ORG, payload)).toEqual({ sql: "INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", values: [ORG, JSON.stringify(payload)] });
    expect(() => outboxStatement(ORG, { ...payload, incidentId: 'inc-1' })).toThrow();
    expect(() => outboxStatement(ORG, { ...payload, reason: '' })).toThrow();
    expect(IncidentNotifySchema.safeParse({ ...payload, extra: 1 }).success).toBe(false);
    expect(IncidentNotifySchema.safeParse({ ...payload, audience: 'admins' }).success).toBe(true);
    expect(IncidentNotifySchema.safeParse({ ...payload, audience: 'escalation', index: 2 }).success).toBe(true);
    expect(IncidentNotifySchema.safeParse({ ...payload, index: -1 }).success).toBe(false);
  });

  it('T-299: the stamp bounds are the worker\'s (notifier/oncall/instants.ts, notifier/core/payload.ts) and the schema holds them', () => {
    expect([DECISION_AT_MIN, DECISION_AT_MAX, PLAN_BASE_MAX]).toEqual([Date.UTC(2020, 0, 1), Date.UTC(2100, 0, 1), 1_000_000]);
    const payload = { v: 1, source: 'incident', incidentId: NEW_ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' } as const;
    for (const ok of [{ at: DECISION_AT_MIN }, { at: DECISION_AT_MAX }, { planBase: 0 }, { planBase: PLAN_BASE_MAX }, { at: T0, planBase: 3 }]) {
      expect(IncidentNotifySchema.safeParse({ ...payload, ...ok }).success).toBe(true);
      expect(JSON.parse(String(outboxStatement(ORG, { ...payload, ...ok }).values[1]))).toEqual({ ...payload, ...ok });
    }
    for (const bad of [{ at: DECISION_AT_MIN - 1 }, { at: DECISION_AT_MAX + 1 }, { at: T0 + 0.5 }, { at: String(T0) }, { planBase: -1 }, { planBase: PLAN_BASE_MAX + 1 }, { planBase: 1.5 }]) {
      expect(IncidentNotifySchema.safeParse({ ...payload, ...bad }).success).toBe(false);
    }
  });
});

describe('openManual', () => {
  /** `clock`: what the database clock answers (T-299); by default T0, while the caller's `now` is a day later and never read. */
  function scripted(o: { windows?: Row[]; clock?: Row[] } = {}): { query: Query; calls: { sql: string; values: readonly unknown[] }[] } {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const query: Query = (sql, values = []) => {
      calls.push({ sql, values });
      if (sql === CLOCK_SQL) return Promise.resolve(o.clock ?? [{ now_at: new Date(T0) }]);
      if (sql.includes('FROM policy_bindings')) return Promise.resolve([]);
      if (sql.includes('FROM memberships')) return Promise.resolve([{ user_id: ACTOR }]);
      if (sql.includes('FROM maintenance_windows')) return Promise.resolve(o.windows ?? []);
      if (sql.startsWith('INSERT INTO incidents')) return Promise.resolve([{ number: 7 }]);
      if (sql.startsWith('INSERT INTO incident_events') || sql.startsWith('INSERT INTO outbox')) return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected statement: ${sql.slice(0, 60)}`));
    };
    return { query, calls };
  }
  const open = (db: ReturnType<typeof scripted>, serviceId: string | null = SERVICE) => {
    let n = 0;
    return openManual({
      query: db.query,
      orgId: ORG,
      id: NEW_ID,
      now: T0 + 24 * 60 * MIN,
      envId: ENV,
      serviceId,
      severity: 'critical',
      title: 'Checkout down',
      actorId: ACTOR,
      newId: () => `0190a1b2-c3d4-7e5f-8a9b-0000000ee${String(++n).padStart(3, '0')}`,
      params: INTERIM_MANUAL_OPEN_PARAMS,
    });
  };

  it('writes the incident with the admins copy, its two events in one insert and one step-0 message', async () => {
    const db = scripted();
    const opened = await open(db);
    expect(opened).toMatchObject({ number: 7, messages: 1, problem: null, policy: { policyId: null, snapshot: { policyId: 'admins' } } });
    const kinds = db.calls.map((c) => c.sql.split(/\s+/).slice(0, 4).join(' '));
    expect(kinds).toEqual([
      "SELECT date_trunc('milliseconds', statement_timestamp()) AS",
      'SELECT policy_id, service_id, check_kind,',
      'SELECT user_id FROM memberships',
      'SELECT starts_at, ends_at, service_ids',
      'INSERT INTO incidents (org_id,',
      'INSERT INTO incident_events (org_id,',
      'INSERT INTO outbox (org_id,',
    ]);
    const events = db.calls.find((c) => c.sql.startsWith('INSERT INTO incident_events'));
    expect(events?.values.filter((v) => v === 'opened' || v === 'notified')).toEqual(['opened', 'notified']);
    const outbox = db.calls.find((c) => c.sql.startsWith('INSERT INTO outbox'));
    expect(JSON.parse(String(outbox?.values[1]))).toEqual({ v: 1, source: 'incident', incidentId: NEW_ID, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0', at: T0, planBase: 0 });
  });

  it('T-299: decided at the database clock, read first (after the caller\'s locks): started_at, the timer and the stamp, never the caller\'s now', async () => {
    const at = T0 + 7 * MIN;
    const db = scripted({ clock: [{ now_at: new Date(at) }] });
    await open(db);
    expect(db.calls[0]?.sql).toBe(CLOCK_SQL);
    expect(db.calls.filter((c) => c.sql === CLOCK_SQL)).toHaveLength(1);
    const insert = db.calls.find((c) => c.sql.startsWith('INSERT INTO incidents'));
    // started_at ($11), last_notified_at, last_step_at and last_alert_at ($18..$20) at the clock of the database.
    expect([10, 17, 18, 19].map((i) => insert?.values[i])).toEqual([new Date(at), new Date(at), new Date(at), new Date(at)]);
    expect(db.calls.flatMap((c) => c.values).some((v) => v instanceof Date && v.getTime() >= T0 + 24 * 60 * MIN)).toBe(false);
    const window = db.calls.find((c) => c.sql.includes('FROM maintenance_windows'));
    expect(window?.values[1]).toEqual(new Date(at));
    const outbox = db.calls.find((c) => c.sql.startsWith('INSERT INTO outbox'));
    expect(JSON.parse(String(outbox?.values[1]))).toMatchObject({ at, planBase: 0 });
  });

  it('T-299: a database without a clock rolls the opening back before anything is read or written', async () => {
    for (const clock of [[], [{ now_at: null }], [{ now_at: 'now' }], [{ now_at: new Date(Number.NaN) }]]) {
      const db = scripted({ clock });
      await expect(open(db)).rejects.toThrow(/no clock/);
      expect(db.calls.map((c) => c.sql)).toEqual([CLOCK_SQL]);
    }
  });

  it('a window over the service decides by the parameter; an incident without a service reads no window', async () => {
    const windows = [{ starts_at: new Date(T0 - MIN), ends_at: new Date(T0 + MIN), service_ids: [SERVICE] }];
    const inWindow = scripted({ windows });
    expect((await open(inWindow)).messages).toBe(1);
    const alone = scripted({ windows });
    await open(alone, null);
    expect(alone.calls.some((c) => c.sql.includes('maintenance_windows'))).toBe(false);
  });
});
