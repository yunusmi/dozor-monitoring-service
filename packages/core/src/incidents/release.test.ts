// Vectors of decideRelease (release.ts): the release of an absorbed incident whose root no longer carries its alarm (T-265,
// found during T-233). One definition: a failing round (decideRound, opening.ts) writes exactly the same change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, incident, roundParams, seq } from './fixtures.ts';
import { decideRelease } from './index.ts';
import type { ReleaseDecision, ReleaseInput } from './index.ts';
import { decideRound } from './round.ts';
import type { RoundInput } from './round.ts';
import { DAY_MS, MINUTE_MS } from './types.ts';
import type { EscalationGap, Incident, IncidentChange } from './types.ts';

const NOW = 5_000_000;
const none: unknown = undefined;
const GAP: EscalationGap = { kind: 'gap', ms: 5 * MINUTE_MS };

// An own incident of chk-1 (svc-api) absorbed into inc-db, told at its opening, its timer kept while it waited.
const absorbed = (over: Partial<Incident> = {}): Incident =>
  incident({ id: 'inc-own', rootServiceId: 'svc-api', groupedInto: 'inc-db', escalateAt: NOW + 100_000, escalationWaits: 'grouped', ...over });
// Lifted while it was absorbed: nobody was ever told.
const neverTold = (over: Partial<Incident> = {}): Incident =>
  absorbed({ lastNotifiedAt: null, lastStepAt: null, escalateAt: NOW - 10, ...over });
const input = (over: Partial<ReleaseInput> = {}): ReleaseInput => ({ at: NOW, muted: false, gap: GAP, ...over });

function released(d: ReleaseDecision): { change: IncidentChange; problem: string | null } {
  if (d.kind !== 'release') throw new Error(`expected a release, got ${JSON.stringify(d)}`);
  return d;
}

// A failing round of chk-1 with the given open incidents, own incidents absorbed by the dependency (Q-31).
function round(openIncidents: readonly Incident[], escalation: EscalationGap): RoundInput {
  return {
    at: NOW,
    check: check({ serviceId: 'svc-api' }),
    rounds: seq('FF'),
    quorum: { minLocations: 2, underProvisioned: 'block', agentWithClouds: 'confirms_alone', whenSilent: 'too_few_or_could_confirm' },
    flap: { n: 2, m: 3, window: 'lastM' },
    cursor: { lastRoundAt: null, closedRoundAt: null },
    openIncidents,
    alerts: [{ incidentId: 'inc-own', checkId: 'chk-1', wake: 'done' }],
    dependency: { kind: 'graph', dependsOn: new Map([['svc-api', ['svc-db']]]) },
    maintenanceWindows: [],
    newIncidentId: 'inc-new',
    escalation,
    params: roundParams({ ownVsGrouping: 'group_first_absorb_own' }),
  };
}
// The root is still open but acknowledged by somebody else: it carries nobody's alarm, so the own incident is released.
const quietRoot = incident({ id: 'inc-db', rootCheckId: 'chk-db', rootServiceId: 'svc-db', status: 'acknowledged', escalateAt: null });

const gaps: readonly EscalationGap[] = [GAP, { kind: 'gap', ms: 0 }, { kind: 'none' }, { kind: 'unknown' }, { kind: 'gap', ms: Number.NaN }];

test('one definition: a round whose root stops carrying the alarm releases with exactly the change of decideRelease', () => {
  for (const own of [absorbed(), neverTold()]) {
    for (const gap of gaps) {
      const d = decideRound(round([own, quietRoot], gap));
      assert.ok(d.status === 'decided' && d.outcome.action === 'group', JSON.stringify(d));
      if (d.status !== 'decided' || d.outcome.action !== 'group') return;
      const mine = released(decideRelease(own, input({ gap })));
      assert.deepEqual(d.outcome.own, mine.change);
      // The round reports the same problem of a broken gap.
      assert.deepEqual(d.warnings, mine.problem === null ? [] : [mine.problem]);
    }
  }
});

test('one definition: a round whose root is gone writes the release plus only what a failing round writes (last_alert_at)', () => {
  const acked = neverTold({ status: 'acknowledged', ackedAt: NOW - 100, escalateAt: null });
  for (const own of [absorbed(), neverTold(), acked]) {
    for (const gap of gaps) {
      const d = decideRound(round([own], gap));
      assert.ok(d.status === 'decided' && d.outcome.action === 'update', JSON.stringify(d));
      if (d.status !== 'decided' || d.outcome.action !== 'update') return;
      const mine = released(decideRelease(own, input({ gap })));
      const { lastAlertAt, ...rest } = d.outcome.change.patch;
      assert.equal(lastAlertAt, NOW);
      assert.deepEqual(rest, mine.change.patch);
      assert.deepEqual(d.outcome.change.events, mine.change.events);
      assert.deepEqual(d.outcome.change.timers, mine.change.timers);
    }
  }
});

test('told before: the pointer and the wait are cleared with a released note; nothing is sent, the kept timer is not touched', () => {
  const own = absorbed({ escalationLevel: 2, escalateAt: NOW - 5 });
  assert.deepEqual(decideRelease(own, input()), {
    kind: 'release',
    problem: null,
    change: {
      incidentId: 'inc-own',
      incident: { ...own, groupedInto: null, escalationWaits: null },
      patch: { groupedInto: null, escalationWaits: null },
      expect: { status: 'triggered', groupedInto: 'inc-db' },
      events: [{ type: 'note', at: NOW, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-db' } }],
      timers: [],
    },
  });
  // The gap is not read: a broken one is no problem when nothing is armed.
  assert.equal(released(decideRelease(own, input({ gap: { kind: 'gap', ms: -1 } }))).problem, null);
  // Told once is enough: only a step is still null, or only the notification.
  assert.deepEqual(released(decideRelease(absorbed({ lastStepAt: null }), input())).change.timers, []);
  assert.deepEqual(released(decideRelease(absorbed({ lastNotifiedAt: null }), input())).change.timers, []);
});

test('first_notice: never told (lifted while absorbed) gets step 0 now and its timer armed with the wait of its own copy', () => {
  const own = neverTold();
  assert.deepEqual(decideRelease(own, input()), {
    kind: 'release',
    problem: null,
    change: {
      incidentId: 'inc-own',
      incident: { ...own, groupedInto: null, lastNotifiedAt: NOW, lastStepAt: NOW, escalateAt: NOW + 5 * MINUTE_MS, escalationWaits: null },
      patch: { groupedInto: null, lastNotifiedAt: NOW, lastStepAt: NOW, escalateAt: NOW + 5 * MINUTE_MS, escalationWaits: null },
      // What it read: a concurrent step, notification or timer move is a conflict, not a second step 0.
      expect: { status: 'triggered', groupedInto: 'inc-db', lastNotifiedAt: null, lastStepAt: null, escalateAt: NOW - 10 },
      events: [
        { type: 'note', at: NOW, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-db' } },
        { type: 'notified', at: NOW, actorId: null, data: { reason: 'first_notice' } },
      ],
      timers: [
        { kind: 'cancel', incidentId: 'inc-own', name: 'escalate' },
        { kind: 'schedule', incidentId: 'inc-own', name: 'escalate', at: NOW + 5 * MINUTE_MS, index: 1 },
      ],
    },
  });
});

test('first_notice timer: the wait is the given copy of its own policy, bounded; a broken wait is armed for now and reported', () => {
  const vectors: readonly (readonly [gap: unknown, escalateAt: number | null, problem: string | null])[] = [
    [{ kind: 'gap', ms: 7 * MINUTE_MS }, NOW + 7 * MINUTE_MS, null],
    [{ kind: 'gap', ms: 0 }, NOW, null],
    [{ kind: 'gap', ms: DAY_MS }, NOW + DAY_MS, null],
    [{ kind: 'gap', ms: DAY_MS + 1 }, NOW, 'escalation gap'],
    [{ kind: 'gap', ms: -1 }, NOW, 'escalation gap'],
    [{ kind: 'gap', ms: Number.NaN }, NOW, 'escalation gap'],
    [{ kind: 'gap', ms: Number.POSITIVE_INFINITY }, NOW, 'escalation gap'],
    [{ kind: 'gap' }, NOW, 'escalation gap'],
    [{ kind: 'later' }, NOW, 'escalation gap'],
    [none, NOW, 'escalation gap'],
    // No policy: nothing is armed, the old timer is cancelled.
    [{ kind: 'none' }, null, null],
    // The policy could not be read: armed for now, the timer path asks for it again (types.ts EscalationGap).
    [{ kind: 'unknown' }, NOW, null],
  ];
  for (const [gap, escalateAt, problem] of vectors) {
    const r = released(decideRelease(neverTold(), input({ gap: gap as EscalationGap })));
    const label = JSON.stringify(gap) ?? 'undefined';
    assert.equal(r.change.patch.escalateAt, escalateAt, label);
    assert.equal(r.problem, problem, label);
    const cancel = { kind: 'cancel', incidentId: 'inc-own', name: 'escalate' } as const;
    const expected = escalateAt === null ? [cancel] : [cancel, { kind: 'schedule', incidentId: 'inc-own', name: 'escalate', at: escalateAt, index: 1 }];
    assert.deepEqual(r.change.timers, expected, label);
  }
  // The scheduled step follows its own level.
  const deeper = released(decideRelease(neverTold({ escalationLevel: 2, planBase: 2 }), input()));
  assert.deepEqual(deeper.change.timers.at(-1), { kind: 'schedule', incidentId: 'inc-own', name: 'escalate', at: NOW + 5 * MINUTE_MS, index: 3 });
});

test('muted stays absorbed: a window or the label keeps it, told or not, and nothing is sent', () => {
  for (const own of [absorbed(), neverTold()]) {
    assert.deepEqual(decideRelease(own, input({ muted: true })), { kind: 'none', reason: 'muted' });
  }
  // The label is read from the row as well: a caller that passes only the window never pages a labelled incident.
  for (const own of [absorbed({ maintenance: true }), neverTold({ maintenance: true, escalateAt: null })]) {
    assert.deepEqual(decideRelease(own, input({ muted: false })), { kind: 'none', reason: 'muted' });
    assert.deepEqual(decideRelease(own, input({ muted: true })), { kind: 'none', reason: 'muted' });
  }
});

test('an acknowledged incident is released without a message: step 0 is owed only to a triggered one', () => {
  const own = neverTold({ status: 'acknowledged', ackedAt: NOW - 100, escalateAt: null });
  const r = released(decideRelease(own, input()));
  assert.deepEqual(r.change.patch, { groupedInto: null, escalationWaits: null });
  assert.deepEqual(r.change.expect, { status: 'acknowledged', groupedInto: 'inc-db' });
  assert.deepEqual(r.change.events.map((e) => e.type), ['note']);
  assert.deepEqual(r.change.timers, []);
});

test('nothing to release: a free incident, a resolved one; a free one first, then resolved, then muted', () => {
  assert.deepEqual(decideRelease(absorbed({ groupedInto: null }), input()), { kind: 'none', reason: 'not_absorbed' });
  assert.deepEqual(decideRelease(absorbed({ status: 'resolved', resolvedAt: NOW - 1 }), input()), { kind: 'none', reason: 'resolved' });
  assert.deepEqual(decideRelease(absorbed({ groupedInto: null, status: 'resolved' }), input({ muted: true })), { kind: 'none', reason: 'not_absorbed' });
  assert.deepEqual(decideRelease(absorbed({ status: 'resolved' }), input({ muted: true })), { kind: 'none', reason: 'resolved' });
});

test('fails closed: a broken column it reads or a broken input writes nothing; the broken column is named first', () => {
  const cases: readonly (readonly [Incident, ReleaseInput, string])[] = [
    [absorbed({ lastStepAt: Number.NaN }), input(), 'incident.lastStepAt'],
    [absorbed({ lastNotifiedAt: none as number }), input(), 'incident.lastNotifiedAt'],
    [absorbed({ escalateAt: Number.POSITIVE_INFINITY }), input(), 'incident.escalateAt'],
    [absorbed({ escalationWaits: 'later' as Incident['escalationWaits'] }), input(), 'incident.escalationWaits'],
    [absorbed({ escalationLevel: -1 }), input(), 'incident.escalationLevel'],
    [absorbed({ maintenance: none as boolean }), input(), 'incident.maintenance'],
    [absorbed({ groupedInto: '' }), input(), 'incident.groupedInto'],
    [absorbed({ groupedInto: none as string }), input(), 'incident.groupedInto'],
    [absorbed({ status: 'open' as Incident['status'] }), input(), 'incident.status'],
    [absorbed({ id: '' }), input(), 'incident.id'],
    // A broken row is named even if it would not be released anyway.
    [absorbed({ groupedInto: null, lastStepAt: Number.NaN }), input({ muted: true }), 'incident.lastStepAt'],
    [absorbed(), input({ at: Number.NaN }), 'input.at'],
    [absorbed(), input({ at: Number.POSITIVE_INFINITY }), 'input.at'],
    [absorbed(), input({ at: none as number }), 'input.at'],
    [absorbed(), input({ muted: none as boolean }), 'input.muted'],
    [absorbed(), input({ muted: 'false' as unknown as boolean }), 'input.muted'],
    [absorbed({ lastStepAt: Number.NaN }), input({ at: Number.NaN }), 'incident.lastStepAt'],
  ];
  for (const [own, given, field] of cases) assert.deepEqual(decideRelease(own, given), { kind: 'invalid', field }, field);
  // A column it does not read never blocks the release (closing.ts: a person can always end an incident).
  assert.equal(decideRelease(absorbed({ lastAlertAt: Number.NaN, startedAt: Number.NaN }), input()).kind, 'release');
});

test('pure: the incident and the input are not changed, the same call decides the same', () => {
  const own = Object.freeze(neverTold());
  const given = Object.freeze(input());
  const first = decideRelease(own, given);
  assert.deepEqual(decideRelease(own, given), first);
  assert.deepEqual(own, neverTold());
  assert.notEqual(released(first).change.incident, own);
});
