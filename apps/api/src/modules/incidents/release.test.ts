// The release of the incidents absorbed into a resolved root. The rule is core's decideRelease (its vectors live in core
// release.test.ts); here, with the API's ids and shapes: core's round release (decideRound, an own incident whose root is gone,
// BUSINESS_LOGIC 4 / opening.ts updateOwn) writes the same columns, events and timers as decideRelease for the same incident and
// instant; core adds only what a failing round itself writes (last_alert_at). Then the statements and their lock order.
import { decideRelease, decideRound, type EscalationGap, type Incident, type Round, type RoundParams } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import type { Query } from './escalate.ts';
import { MAX_RELEASED, releaseAbsorbed } from './release.ts';
import type { Row } from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const ROOT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d0';
const CHILD = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);
const MIN = 60_000;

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

function child(over: Partial<Incident> = {}): Incident {
  return {
    id: CHILD,
    kind: 'check',
    envId: ENV,
    rootCheckId: CHECK,
    rootServiceId: SERVICE,
    agentId: null,
    severity: 'critical',
    status: 'triggered',
    startedAt: T0 - 30 * MIN,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: T0 - 30 * MIN,
    lastStepAt: T0 - 30 * MIN,
    lastAlertAt: T0 - 30 * MIN,
    escalateAt: T0 + MIN,
    escalationWaits: 'grouped',
    maintenance: false,
    groupedInto: ROOT,
    openedRoundAt: T0 - 31 * MIN,
    closedRoundAt: null,
    ...over,
  };
}

const failing = (at: number, verdict: Round['verdict'] = null): Round => ({
  at,
  deadlineAt: at + 30_000,
  expected: [
    { location: 'fra', source: 'cloud', offline: false },
    { location: 'hel', source: 'cloud', offline: false },
  ],
  results: [
    { location: 'fra', outcome: 'fail' },
    { location: 'hel', outcome: 'fail' },
  ],
  verdict,
});

/** core: a failing round of the check of an own incident absorbed into a root that is no longer open. */
function coreRelease(own: Incident, gap: EscalationGap) {
  const d = decideRound({
    at: T0,
    check: { id: CHECK, serviceId: SERVICE, envId: ENV, severity: own.severity },
    rounds: [failing(T0 - 60_000, 'fail'), failing(T0 - 30_000)],
    quorum: { minLocations: 2, underProvisioned: 'block', agentWithClouds: 'confirms_alone', whenSilent: 'too_few_or_could_confirm' },
    flap: { n: 2, m: 3, window: 'lastM' },
    cursor: { lastRoundAt: T0 - 60_000, closedRoundAt: null },
    openIncidents: [own],
    alerts: [{ incidentId: own.id, checkId: CHECK, wake: 'done' }],
    dependency: { kind: 'graph', dependsOn: new Map() },
    maintenanceWindows: [],
    newIncidentId: '0190a1b2-c3d4-7e5f-8a9b-0000000000d9',
    escalation: gap,
    params: ENGINE_ROUND,
  });
  if (d.status !== 'decided' || d.outcome.action !== 'update') throw new Error(`core did not update the own incident: ${JSON.stringify(d)}`);
  return d.outcome.change;
}

/** What a failing round writes in any case (core touch): not part of a release. */
const withoutRound = (patch: Readonly<Record<string, unknown>>): Record<string, unknown> => Object.fromEntries(Object.entries(patch).filter(([key]) => key !== 'lastAlertAt'));

describe('decideRelease is core release of an absorbed incident', () => {
  it('told before: the pointer and the wait are cleared, a released note, nothing sent, the timer kept', () => {
    const own = child();
    const core = coreRelease(own, { kind: 'gap', ms: 5 * MIN });
    const mine = decideRelease(own, { at: T0, muted: false, gap: { kind: 'gap', ms: 5 * MIN } });
    if (mine.kind !== 'release') throw new Error('expected a release');
    expect(mine.change.patch).toEqual(withoutRound(core.patch));
    expect(mine.change.events).toEqual(core.events);
    expect(mine.change.timers).toEqual(core.timers);
    expect(mine.change.patch).toEqual({ groupedInto: null, escalationWaits: null });
    expect(mine.change.expect).toEqual({ status: 'triggered', groupedInto: ROOT });
    expect(mine.change.events).toEqual([{ type: 'note', at: T0, actorId: null, data: { kind: 'released', rootIncidentId: ROOT } }]);
  });

  for (const gap of [{ kind: 'gap', ms: 5 * MIN }, { kind: 'none' }, { kind: 'unknown' }] as const) {
    it(`never told (lifted while absorbed): step 0 now as a first_notice, the timer armed by its copy (${gap.kind})`, () => {
      const own = child({ lastNotifiedAt: null, lastStepAt: null, escalateAt: T0 - MIN, escalationWaits: 'grouped' });
      const core = coreRelease(own, gap);
      const mine = decideRelease(own, { at: T0, muted: false, gap });
      if (mine.kind !== 'release') throw new Error('expected a release');
      expect(mine.change.patch).toEqual(withoutRound(core.patch));
      expect(mine.change.events).toEqual(core.events);
      expect(mine.change.timers).toEqual(core.timers);
      expect(mine.change.events.at(-1)).toEqual({ type: 'notified', at: T0, actorId: null, data: { reason: 'first_notice' } });
      expect(mine.change.expect).toEqual({ status: 'triggered', groupedInto: ROOT, lastNotifiedAt: null, lastStepAt: null, escalateAt: T0 - MIN });
    });
  }

  it('an acknowledged incident is released without a message (step 0 is owed only to a triggered one)', () => {
    const own = child({ status: 'acknowledged', ackedAt: T0 - MIN, lastNotifiedAt: null, lastStepAt: null, escalateAt: null });
    const core = coreRelease(own, { kind: 'gap', ms: 5 * MIN });
    const mine = decideRelease(own, { at: T0, muted: false, gap: { kind: 'gap', ms: 5 * MIN } });
    if (mine.kind !== 'release') throw new Error('expected a release');
    expect(mine.change.patch).toEqual(withoutRound(core.patch));
    expect(mine.change.events.map((e) => e.type)).toEqual(['note']);
  });

  it('a muted incident is not released (as core keeps a labelled own incident absorbed); nor a resolved or a free one', () => {
    const labelled = child({ maintenance: true, lastNotifiedAt: null, lastStepAt: null, escalateAt: null, escalationWaits: null });
    const core = coreRelease(labelled, { kind: 'gap', ms: 5 * MIN });
    expect(core.patch.groupedInto).toBeUndefined();
    expect(decideRelease(labelled, { at: T0, muted: true, gap: { kind: 'none' } })).toEqual({ kind: 'none', reason: 'muted' });
    expect(decideRelease(child({ status: 'resolved', resolvedAt: T0 - MIN }), { at: T0, muted: false, gap: { kind: 'none' } })).toEqual({ kind: 'none', reason: 'resolved' });
    expect(decideRelease(child({ groupedInto: null }), { at: T0, muted: false, gap: { kind: 'none' } })).toEqual({ kind: 'none', reason: 'not_absorbed' });
  });

  it('a row with a broken column it reads is not written', () => {
    expect(decideRelease(child({ lastStepAt: Number.NaN }), { at: T0, muted: false, gap: { kind: 'none' } })).toEqual({ kind: 'invalid', field: 'incident.lastStepAt' });
    expect(decideRelease(child({ escalationWaits: 'later' as Incident['escalationWaits'] }), { at: T0, muted: false, gap: { kind: 'none' } })).toMatchObject({ kind: 'invalid' });
  });
});

describe('releaseAbsorbed', () => {
  const COPY = { policyId: 'p-1', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [] }, { delayMin: 5, targets: [] }] };
  function rowOf(i: Incident, extra: Readonly<Record<string, unknown>> = {}): Row {
    const d = (v: number | null) => (v === null ? null : new Date(v));
    return {
      id: i.id,
      kind: i.kind,
      env_id: i.envId,
      root_check_id: i.rootCheckId,
      root_service_id: i.rootServiceId,
      agent_id: i.agentId,
      severity: i.severity,
      status: i.status,
      started_at: new Date(i.startedAt),
      acked_at: d(i.ackedAt),
      acked_by: i.ackedBy,
      resolved_at: d(i.resolvedAt),
      escalated: i.escalated,
      escalation_level: i.escalationLevel,
      escalation_plan_base: i.planBase,
      last_notified_at: d(i.lastNotifiedAt),
      last_step_at: d(i.lastStepAt),
      last_alert_at: d(i.lastAlertAt),
      escalate_at: d(i.escalateAt),
      escalation_waits: i.escalationWaits,
      maintenance: i.maintenance,
      grouped_into: i.groupedInto,
      opened_round_at: d(i.openedRoundAt),
      closed_round_at: d(i.closedRoundAt),
      escalation_policy_snapshot: COPY,
      policy_id: null,
      ...extra,
    };
  }
  function scripted(children: Row[], windows: Row[] = []) {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const query: Query = (sql, values = []) => {
      calls.push({ sql, values });
      if (sql.includes('grouped_into = $2')) return Promise.resolve(children);
      if (sql.includes('FROM maintenance_windows')) return Promise.resolve(windows);
      if (sql.startsWith('UPDATE incidents')) return Promise.resolve([{ id: values[1] }]);
      if (sql.startsWith('INSERT INTO incident_events') || sql.startsWith('INSERT INTO outbox')) return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected statement: ${sql.slice(0, 60)}`));
    };
    return { query, calls };
  }
  const run = (db: ReturnType<typeof scripted>, warnings: unknown[] = []) =>
    releaseAbsorbed(db.query, ORG, ROOT, ENV, T0, () => '0190a1b2-c3d4-7e5f-8a9b-00000000ee01', (event, fields) => warnings.push({ event, ...fields }));

  it('locks the open absorbed incidents of the root in its environment only, in id order, waiting, bounded', async () => {
    const db = scripted([]);
    expect(await run(db)).toEqual([]);
    const [lock] = db.calls;
    expect(lock?.sql).toMatch(/WHERE org_id = \$1 AND grouped_into = \$2 AND env_id = \$3 AND status <> 'resolved' ORDER BY id LIMIT \$4 FOR NO KEY UPDATE$/);
    expect(lock?.sql).not.toContain('SKIP LOCKED');
    expect(lock?.values).toEqual([ORG, ROOT, ENV, MAX_RELEASED + 1]);
    // Nothing absorbed: nothing else is read.
    expect(db.calls).toHaveLength(1);
  });

  it('releases each one with ONE conditional update, its events, and a step-0 message for one never told', async () => {
    const told = child();
    const never = child({ id: '0190a1b2-c3d4-7e5f-8a9b-0000000000d2', lastNotifiedAt: null, lastStepAt: null, escalateAt: T0 - MIN });
    const db = scripted([rowOf(told), rowOf(never)]);
    expect(await run(db)).toEqual([
      { incidentId: CHILD, envId: ENV, messages: 0 },
      { incidentId: never.id, envId: ENV, messages: 1 },
    ]);
    const updates = db.calls.filter((c) => c.sql.startsWith('UPDATE incidents'));
    expect(updates[0]?.sql).toBe(
      'UPDATE incidents SET escalation_waits = $3, grouped_into = $4 WHERE org_id = $1 AND id = $2 AND status IS NOT DISTINCT FROM $5 AND grouped_into IS NOT DISTINCT FROM $6 RETURNING id',
    );
    // The timer of the one never told: now + the wait after step 0 of its own copy (5 min).
    expect(updates[1]?.sql).toContain('escalate_at = $');
    expect(updates[1]?.values.some((v) => v instanceof Date && v.getTime() === T0 + 5 * MIN)).toBe(true);
    const outbox = db.calls.filter((c) => c.sql.startsWith('INSERT INTO outbox')).map((c) => JSON.parse(String(c.values[1])) as unknown);
    expect(outbox).toEqual([{ v: 1, source: 'incident', incidentId: never.id, envId: ENV, severity: 'critical', reason: 'first_notice', audience: 'step0' }]);
  });

  it('keeps one in a window absorbed, skips a broken one with a warning, and warns when more are absorbed than one resolve releases', async () => {
    const inWindow = rowOf(child());
    const broken = rowOf(child({ id: '0190a1b2-c3d4-7e5f-8a9b-0000000000d3' }), { escalation_level: 'x' });
    const windows = [{ starts_at: new Date(T0 - MIN), ends_at: new Date(T0 + MIN), service_ids: [SERVICE] }];
    const warnings: unknown[] = [];
    expect(await run(scripted([inWindow, broken], windows), warnings)).toEqual([]);
    expect(warnings).toEqual([{ event: 'incident.release_invalid', orgId: ORG, incidentId: '0190a1b2-c3d4-7e5f-8a9b-0000000000d3', field: 'incident.escalationLevel' }]);
    const many = Array.from({ length: MAX_RELEASED + 1 }, () => rowOf(child({ maintenance: true })));
    const overflow: unknown[] = [];
    await run(scripted(many), overflow);
    expect(overflow).toEqual([{ event: 'incident.release_overflow', orgId: ORG, incidentId: ROOT, max: MAX_RELEASED }]);
  });
});
