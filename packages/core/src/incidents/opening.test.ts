import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, flapParams, incident, quorumParams, roundParams, seq, window } from './fixtures.ts';
import { transitiveDependencies } from './grouping.ts';
import type { AlertWake, FailureOutcome } from './opening.ts';
import { decideRound } from './round.ts';
import type { RoundInput, RoundOutcome, RoundParams } from './round.ts';
import type { Incident } from './types.ts';

const NOW = 5_000_000;
const none: unknown = undefined;
const svc1 = new Map<string, readonly string[]>();

function input(over: Partial<RoundInput> = {}): RoundInput {
  return {
    at: NOW,
    check: check({ serviceId: 'svc-api' }),
    rounds: seq('FF'),
    quorum: quorumParams(),
    flap: flapParams(),
    cursor: { lastRoundAt: null, closedRoundAt: null },
    openIncidents: [],
    alerts: [],
    dependency: { kind: 'graph', dependsOn: svc1 },
    maintenanceWindows: [],
    newIncidentId: 'inc-new',
    escalation: { kind: 'gap', ms: 300_000 },
    params: roundParams(),
    ...over,
  };
}

const P = (p: Partial<RoundParams>) => ({ params: roundParams(p) });

function decide(over: Partial<RoundInput> = {}): RoundOutcome {
  const d = decideRound(input(over));
  if (d.status !== 'decided') throw new Error(`not decided: ${JSON.stringify(d)}`);
  return d.outcome;
}

type Of<A extends FailureOutcome['action']> = Extract<FailureOutcome, { action: A }>;
function as<A extends FailureOutcome['action']>(o: RoundOutcome, action: A): Of<A> {
  if (o.action !== action) throw new Error(`expected ${action}, got ${o.action}`);
  return o as Of<A>;
}
// What happened, in one word and the incident it happened to.
const to = (o: RoundOutcome): string =>
  o.action === 'update' || o.action === 'group' ? `${o.action} ${o.change.incidentId}` : o.action;
const row = (incidentId: string, wake: AlertWake, checkId = 'chk-1') => ({ incidentId, checkId, wake });

test('a tripped failed run opens a new incident: every field, events, timer, alert', () => {
  assert.deepEqual(decide(), {
    action: 'open',
    incident: {
      id: 'inc-new',
      kind: 'check',
      envId: 'prod',
      rootCheckId: 'chk-1',
      rootServiceId: 'svc-api',
      agentId: null,
      severity: 'critical',
      status: 'triggered',
      startedAt: NOW,
      ackedAt: null,
      ackedBy: null,
      resolvedAt: null,
      escalated: false,
      escalationLevel: 0,
      planBase: 0,
      lastNotifiedAt: NOW,
      lastStepAt: NOW,
      lastAlertAt: NOW,
      escalateAt: NOW + 300_000,
      escalationWaits: null,
      maintenance: false,
      groupedInto: null,
      openedRoundAt: 2000,
      closedRoundAt: null,
    },
    alert: { incidentId: 'inc-new', checkId: 'chk-1', at: NOW, isNew: true, expectWake: null, wake: 'done' },
    events: [
      { type: 'opened', at: NOW, actorId: null, data: { checkId: 'chk-1', severity: 'critical', maintenance: false } },
      { type: 'notified', at: NOW, actorId: null, data: { reason: 'opened' } },
    ],
    timers: [{ kind: 'schedule', incidentId: 'inc-new', name: 'escalate', at: NOW + 300_000, index: 1 }],
    notify: true,
  });
});

test('no escalation policy: nothing is scheduled', () => {
  const o = as(decide({ escalation: { kind: 'none' } }), 'open');
  assert.deepEqual([o.timers, o.incident.escalateAt, o.notify], [[], null, true]);
});

test('an open incident of the same check/env: last_alert and the alert row, started_at untouched, no notification', () => {
  const own = incident({ startedAt: 100, lastAlertAt: 200, rootServiceId: 'svc-api' });
  assert.deepEqual(decide({ openIncidents: [own], alerts: [row('inc-1', 'done')] }), {
    action: 'update',
    change: {
      incidentId: 'inc-1',
      incident: { ...own, lastAlertAt: NOW },
      patch: { lastAlertAt: NOW },
      expect: {
        status: 'triggered',
        severity: 'critical',
        maintenance: false,
        groupedInto: null,
        escalateAt: null,
        escalationWaits: null,
      },
      events: [],
      timers: [],
    },
    alert: { incidentId: 'inc-1', checkId: 'chk-1', at: NOW, isNew: false, expectWake: 'done', wake: 'done' },
    notify: false,
  });
});

test('last_alert never goes back; the alert row of an own incident is new only when there is none', () => {
  const newer = incident({ lastAlertAt: NOW + 5 });
  const o = as(decide({ openIncidents: [newer], alerts: [row('other', 'done'), row('inc-1', 'done', 'chk-2')] }), 'update');
  assert.deepEqual([o.change.patch, o.alert.isNew, o.alert.expectWake], [{ lastAlertAt: NOW + 5 }, true, null]);
  const first = as(decide({ openIncidents: [incident({ lastAlertAt: null })] }), 'update');
  assert.deepEqual(first.change.patch, { lastAlertAt: NOW });
});

test('an incident of the same check in another environment, resolved, or of an agent does not block a new one', () => {
  const other = incident({ envId: 'stage' });
  const done = incident({ id: 'inc-2', status: 'resolved' });
  const agentInc = incident({ id: 'inc-3', kind: 'agent_offline' });
  const foreign = incident({ id: 'inc-4', rootCheckId: 'chk-2' });
  assert.equal(to(decide({ openIncidents: [other, done, agentInc, foreign] })), 'open');
});

const graph = new Map<string, readonly string[]>([
  ['svc-api', ['svc-db']],
  ['svc-db', ['svc-disk']],
]);
const dependency = { kind: 'graph', dependsOn: graph } as const;
// An escalating critical dependency incident.
const db = (over: Partial<Incident> = {}) =>
  incident({ id: 'inc-db', rootCheckId: 'chk-db', rootServiceId: 'svc-db', escalateAt: NOW + 100_000, ...over });
const disk = (over: Partial<Incident> = {}) =>
  incident({ id: 'inc-disk', rootCheckId: 'chk-disk', rootServiceId: 'svc-disk', ...over });
const groupedEvent = { type: 'grouped', at: NOW, actorId: null, data: { checkId: 'chk-1', serviceId: 'svc-api' } };

test('a failed dependency in the same environment: grouped, the whole decision', () => {
  const root = db();
  assert.deepEqual(decide({ openIncidents: [root], dependency }), {
    action: 'group',
    change: {
      incidentId: 'inc-db',
      incident: { ...root, lastAlertAt: NOW },
      patch: { lastAlertAt: NOW },
      expect: {
        status: 'triggered',
        severity: 'critical',
        maintenance: false,
        groupedInto: null,
        escalateAt: NOW + 100_000,
        escalationWaits: null,
      },
      events: [groupedEvent],
      timers: [],
    },
    alert: { incidentId: 'inc-db', checkId: 'chk-1', at: NOW, isNew: true, expectWake: null, wake: 'done' },
    own: null,
    notify: false,
  });
});

test('the grouped event only for the first alert of a check in the incident', () => {
  const known = as(decide({ openIncidents: [db()], dependency, alerts: [row('inc-db', 'done')] }), 'group');
  assert.deepEqual([known.change.events, known.alert.isNew], [[], false]);
  const other = [row('other', 'done'), row('inc-db', 'done', 'chk-2')];
  const fresh = as(decide({ openIncidents: [db()], dependency, alerts: other }), 'group');
  assert.deepEqual([fresh.change.events, fresh.alert.isNew], [[groupedEvent], true]);
});

test('grouping is transitive and picks the most upstream failed service', () => {
  const both = { openIncidents: [db({ startedAt: 1 }), disk({ startedAt: 2 })], dependency };
  assert.equal(to(decide(both)), 'group inc-disk');
  assert.equal(to(decide({ openIncidents: [disk()], dependency })), 'group inc-disk');
});

test('grouping through a healthy service is a parameter', () => {
  const healthy = (groupThroughHealthyService: boolean, ...list: Incident[]) =>
    to(decide({ openIncidents: list, dependency, ...P({ groupThroughHealthyService }) }));
  assert.equal(healthy(true, disk()), 'group inc-disk');
  assert.equal(healthy(false, disk()), 'open');
  assert.equal(healthy(false, disk(), db()), 'group inc-disk');
});

test('a dependency incident in another environment, resolved, of an agent, or not a dependency does not group', () => {
  const unrelated = incident({ id: 'inc-x', rootCheckId: 'chk-x', rootServiceId: 'svc-other' });
  const noService = incident({ id: 'inc-y', rootCheckId: 'chk-y', rootServiceId: null });
  const list = [db({ envId: 'stage' }), db({ id: 'b', status: 'resolved' }), db({ id: 'c', kind: 'agent_offline' })];
  assert.equal(to(decide({ openIncidents: [...list, unrelated, noService], dependency })), 'open');
});

test('another check of the same service is not its dependency', () => {
  const sibling = incident({ id: 'inc-s', rootCheckId: 'chk-s', rootServiceId: 'svc-api' });
  const loop = new Map([['svc-api', ['svc-api']]]);
  assert.equal(to(decide({ openIncidents: [sibling], dependency: { kind: 'graph', dependsOn: loop } })), 'open');
});

test('cycles terminate; the tie between candidates is broken by start time, then by plain id order', () => {
  const cyc = new Map<string, readonly string[]>([
    ['svc-api', ['svc-db', 'svc-disk']],
    ['svc-db', ['svc-disk']],
    ['svc-disk', ['svc-db']],
  ]);
  assert.deepEqual([...transitiveDependencies(cyc, 'svc-api')].sort(), ['svc-db', 'svc-disk']);
  const ab = new Map([
    ['a', ['b']],
    ['b', ['a']],
  ]);
  assert.deepEqual([...transitiveDependencies(ab, 'a')], ['b']);
  const run = (...list: Incident[]) => to(decide({ openIncidents: list, dependency: { kind: 'graph', dependsOn: cyc } }));
  assert.equal(run(db({ id: 'b', startedAt: 5 }), disk({ id: 'a', startedAt: 9 })), 'group b'); // earliest start
  assert.equal(run(db({ id: 'b', startedAt: 5 }), disk({ id: 'a', startedAt: 5 })), 'group a'); // equal start: smaller id
  assert.equal(run(disk({ id: 'Z', startedAt: 5 }), db({ id: 'a', startedAt: 5 })), 'group Z'); // code units, not locale
});

test('a root resolved by the caller is used; a missing or foreign one falls through to a new incident', () => {
  const run = (rootIncidentId: string | null, root = db()) =>
    to(decide({ openIncidents: [root], dependency: { kind: 'resolved', rootIncidentId } }));
  assert.equal(run('inc-db'), 'group inc-db');
  assert.equal(run(null), 'open');
  assert.equal(run('nope'), 'open');
  assert.equal(run('inc-db', db({ envId: 'stage' })), 'open');
  // A root without a service is still a root when the caller says so.
  assert.equal(run('inc-db', db({ rootServiceId: null })), 'group inc-db');
});

test('a corrupt row is not a root (somebody is woken instead, and it is reported); a corrupt own row is invalid', () => {
  const d0 = decideRound(input({ openIncidents: [db({ escalationLevel: NaN })], dependency }));
  assert.deepEqual(d0.status === 'decided' && [d0.outcome.action, d0.warnings], ['open', ['inc-db: incident.escalationLevel']]);
  const d = decideRound(input({ openIncidents: [incident({ escalationLevel: NaN })] }));
  assert.deepEqual(d, { status: 'invalid', field: 'own incident.escalationLevel' });
});

test('F5: a column the decision does not read never blocks it; a broken kind cannot open a second incident', () => {
  // NaN in last_alert_at, start time or opened round: the round still updates the incident (and repairs last_alert_at).
  const broken = incident({ lastAlertAt: NaN, startedAt: NaN, openedRoundAt: NaN, rootServiceId: 'svc-api' });
  const o = as(decide({ openIncidents: [broken] }), 'update');
  assert.deepEqual(o.change.patch, { lastAlertAt: NOW });
  // A row of this check with a broken kind is the own incident (the unique index says so), not a reason to open another.
  assert.equal(to(decide({ openIncidents: [incident({ kind: none as 'check' })] })), 'update inc-1');
  assert.equal(to(decide({ openIncidents: [incident({ kind: 'agent_offline' })] })), 'open');
});

test('F5: a bad alert row of another incident or another check is not read; a bad row of this check is reported', () => {
  const bad = (incidentId: string, checkId = 'chk-1') => ({ incidentId, checkId, wake: 'x' as 'none' });
  const d = decideRound(input({ openIncidents: [db()], dependency, alerts: [bad('other'), bad('inc-db', 'chk-2')] }));
  assert.deepEqual(d.status === 'decided' && [d.outcome.action, d.warnings], ['group', []]);
  const own = decideRound(input({ openIncidents: [db({ status: 'acknowledged' })], dependency, alerts: [bad('inc-db')] }));
  assert.ok(own.status === 'decided' && own.outcome.action === 'group');
  if (own.status !== 'decided' || own.outcome.action !== 'group') return;
  // Read as "none": the critical check wakes once; the update expects the stored value.
  assert.deepEqual([own.outcome.notify, own.outcome.alert.expectWake, own.outcome.alert.wake], [true, 'x', 'done']);
  assert.deepEqual(own.warnings, ['alert inc-db/chk-1: wake']);
});

// Q-31 / N12

const grouping = ['own_first', 'group_first_absorb_own', 'group_first_keep_own'] as const;
const own = (over: Partial<Incident> = {}) =>
  incident({ id: 'inc-own', rootServiceId: 'svc-api', escalateAt: NOW + 100_000, ...over });

test('Q-31: own incident versus grouping is a parameter', () => {
  const run = (ownVsGrouping: (typeof grouping)[number], ...list: Incident[]) =>
    to(decide({ openIncidents: list, dependency, ...P({ ownVsGrouping }) }));
  assert.equal(run('own_first', own(), db()), 'update inc-own');
  assert.equal(run('group_first_absorb_own', own(), db()), 'group inc-db');
  assert.equal(run('group_first_keep_own', own(), db()), 'group inc-db');
  for (const mode of grouping) assert.equal(run(mode, own()), 'update inc-own');
});

test('the own incident is never its own root', () => {
  const moved = own({ rootServiceId: 'svc-db' }); // opened before the check moved to another service
  for (const ownVsGrouping of ['group_first_absorb_own', 'group_first_keep_own'] as const) {
    const p = P({ ownVsGrouping });
    assert.equal(to(decide({ openIncidents: [moved], dependency, ...p })), 'update inc-own');
    const resolved = { kind: 'resolved', rootIncidentId: 'inc-own' } as const;
    assert.equal(to(decide({ openIncidents: [own()], dependency: resolved, ...p })), 'update inc-own');
    // Nor through an incident that is absorbed into it.
    const ring = [own(), db({ groupedInto: 'inc-own' })];
    assert.equal(to(decide({ openIncidents: ring, dependency, ...p })), 'update inc-own');
  }
});

test('N12: absorbing silences the own incident - pointer and precondition, its timer only waits; keeping leaves it alone', () => {
  const mine = own();
  const o = as(decide({ openIncidents: [mine, db()], dependency, ...P({ ownVsGrouping: 'group_first_absorb_own' }) }), 'group');
  assert.deepEqual(o.own, {
    incidentId: 'inc-own',
    incident: { ...mine, groupedInto: 'inc-db' },
    patch: { groupedInto: 'inc-db' },
    expect: { status: 'triggered', severity: 'critical', groupedInto: null },
    events: [{ type: 'note', at: NOW, actorId: null, data: { kind: 'absorbed', rootIncidentId: 'inc-db' } }],
    timers: [],
  });
  const keep = as(decide({ openIncidents: [own(), db()], dependency, ...P({ ownVsGrouping: 'group_first_keep_own' }) }), 'group');
  assert.equal(keep.own, null);
});

const absorbOwn = P({ ownVsGrouping: 'group_first_absorb_own' });
const ownChange = (mine: Incident, root: Incident, over: Partial<RoundInput> = {}) => {
  const o = as(decide({ openIncidents: [mine, root], dependency, ...absorbOwn, ...over }), 'group');
  return [o.own === null ? 'unchanged' : o.own.patch.groupedInto, o.notify, o.alert.wake];
};

test('F2: an unacknowledged critical incident is never silenced by a root that does not carry the alarm', () => {
  // The root is a warning, acknowledged by somebody else, not escalating, muted, or itself absorbed: the own incident keeps
  // speaking, and the critical check is "done" in the root because its own chain goes on.
  for (const root of [db({ severity: 'warning' }), db({ status: 'acknowledged', escalateAt: null }), db({ escalateAt: null })]) {
    assert.deepEqual(ownChange(own(), root), ['unchanged', false, 'done'], JSON.stringify(root));
  }
  // A muted root is not even joined by an incident that speaks for itself.
  assert.equal(to(decide({ openIncidents: [own(), db({ maintenance: true })], dependency, ...absorbOwn })), 'update inc-own');
  // A root in its window (muting existing incidents) is not joined by it either.
  const rootInWindow = {
    openIncidents: [own(), db()],
    dependency,
    maintenanceWindows: [window(0, NOW + 1, 'svc-db')],
    ...absorbOwn,
  };
  assert.equal(to(decide(rootInWindow)), 'update inc-own');
  // An escalating critical root carries it.
  assert.deepEqual(ownChange(own(), db()), ['inc-db', false, 'done']);
  // A warning own incident is carried by an escalating warning root, a critical one is not.
  // (The check itself is critical now, so the warning root wakes somebody once for it - Q-28.)
  assert.deepEqual(ownChange(own({ severity: 'warning' }), db({ severity: 'warning' })), ['inc-db', true, 'done']);
  assert.deepEqual(ownChange(own(), db({ severity: 'warning' })), ['unchanged', false, 'done']);
  // An acknowledged own incident is absorbed whatever the root does: somebody took it.
  const acked = own({ status: 'acknowledged', escalateAt: null });
  assert.deepEqual(ownChange(acked, db({ status: 'acknowledged', escalateAt: null })), ['inc-db', false, 'done']);
});

test('F2: an own incident whose page went unanswered and whose chain ended does not count as awake', () => {
  // Plan ended (no timer), never acknowledged: the quiet root wakes somebody once for the critical check.
  const ended = own({ escalateAt: null });
  assert.deepEqual(ownChange(ended, db({ status: 'acknowledged', escalateAt: null })), ['unchanged', true, 'done']);
  // A chain that goes on, or an acknowledgement, is awake.
  assert.deepEqual(ownChange(own(), db({ status: 'acknowledged', escalateAt: null })), ['unchanged', false, 'done']);
  assert.deepEqual(
    ownChange(own({ status: 'acknowledged', escalateAt: null }), db({ status: 'acknowledged', escalateAt: null })),
    ['inc-db', false, 'done'],
  );
});

test('F2: an absorbed incident whose root went into a window is released, and a stale pointer is no chain', () => {
  // Joined in "group" mode (it is absorbed into it already), but a muted root carries nobody's alarm.
  const absorbed = own({ groupedInto: 'inc-db' });
  const inRootWindow = { maintenanceWindows: [window(0, NOW + 1, 'svc-db')] };
  assert.deepEqual(ownChange(absorbed, db(), inRootWindow), [null, false, 'owed']);
  // Absorbed into some other incident that is gone: its chain does not go on here, the quiet root wakes somebody once.
  const stale = own({ groupedInto: 'inc-gone' });
  const keep = P({ ownVsGrouping: 'group_first_keep_own' });
  const o = as(
    decide({ openIncidents: [stale, db({ status: 'acknowledged', escalateAt: null })], dependency, ...keep }),
    'group',
  );
  assert.deepEqual([o.notify, o.own], [true, null]);
  // A sound alert row of this check is no warning.
  const d = decideRound(input({ openIncidents: [db()], dependency, alerts: [row('inc-db', 'done')] }));
  assert.deepEqual(d.status === 'decided' && d.warnings, []);
});

test('F2/F3: an absorbed incident is released when its root stops carrying the alarm; nothing is sent by the release', () => {
  const absorbed = own({ groupedInto: 'inc-db' });
  const o = as(
    decide({ openIncidents: [absorbed, db({ status: 'acknowledged', escalateAt: null })], dependency, ...absorbOwn }),
    'group',
  );
  assert.deepEqual(o.own, {
    incidentId: 'inc-own',
    incident: { ...absorbed, groupedInto: null, escalationWaits: null },
    // T-095/1: the release clears the recorded wait.
    patch: { groupedInto: null, escalationWaits: null },
    expect: { status: 'triggered', groupedInto: 'inc-db' },
    events: [{ type: 'note', at: NOW, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-db' } }],
    timers: [],
  });
  // While the own check is in a window (muting existing incidents) it stays absorbed.
  const muted = as(
    decide({
      openIncidents: [absorbed, db({ status: 'acknowledged', escalateAt: null })],
      dependency,
      maintenanceWindows: [window(0, NOW + 1, 'svc-api')],
      ...absorbOwn,
    }),
    'group',
  );
  assert.equal(muted.own, null);
});

test('N12: absorbed once; another root moves the pointer; an absorbed candidate leads to its speaker', () => {
  const p = absorbOwn;
  const again = as(decide({ openIncidents: [own({ groupedInto: 'inc-db' }), db()], dependency, ...p }), 'group');
  assert.equal(again.own, null);
  const moved = as(decide({ openIncidents: [own({ groupedInto: 'inc-old' }), db()], dependency, ...p }), 'group');
  assert.equal(moved.own?.patch.groupedInto, 'inc-db');
  // B was absorbed into C: an alert that depends only on B goes to C, which is the one that speaks.
  const onlyDb = { kind: 'graph', dependsOn: new Map([['svc-api', ['svc-db']]]) } as const;
  const list = [db({ groupedInto: 'inc-disk' }), disk()];
  assert.equal(to(decide({ openIncidents: list, dependency: onlyDb, ...p })), 'group inc-disk');
  assert.equal(to(decide({ openIncidents: [db({ groupedInto: 'gone' })], dependency: onlyDb, ...p })), 'group inc-db');
  const viaCaller = { kind: 'resolved', rootIncidentId: 'inc-db' } as const;
  assert.equal(to(decide({ openIncidents: list, dependency: viaCaller, ...p })), 'group inc-disk');
  // Two incidents that point at each other do not hang the search.
  const ring = [db({ groupedInto: 'inc-disk' }), disk({ groupedInto: 'inc-db' })];
  assert.equal(decide({ openIncidents: ring, dependency: onlyDb, ...p }).action, 'group');
});

test('F3: when the dependency incident is gone and the check still fails, the own incident is released - without a message', () => {
  // Its timer was kept while it was absorbed: the next step comes when that timer is due, not a fresh first gap; its
  // repeats count from its last notification. Nothing is sent by the release itself, so a flapping root sends nothing.
  const absorbed = own({ groupedInto: 'inc-db', escalationLevel: 3, escalateAt: NOW - 5, escalationWaits: 'grouped' });
  const o = as(decide({ openIncidents: [absorbed], dependency, alerts: [row('inc-own', 'done')] }), 'update');
  assert.deepEqual(o.change, {
    incidentId: 'inc-own',
    incident: { ...absorbed, groupedInto: null, escalationWaits: null, lastAlertAt: NOW },
    // T-095/1: the release clears the recorded wait ("grouped" would make it look like a root that carries nothing).
    patch: { lastAlertAt: NOW, groupedInto: null, escalationWaits: null },
    expect: {
      status: 'triggered',
      severity: 'critical',
      maintenance: false,
      groupedInto: 'inc-db',
      escalateAt: NOW - 5,
      escalationWaits: 'grouped',
    },
    events: [{ type: 'note', at: NOW, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-db' } }],
    timers: [],
  });
  assert.equal(o.notify, false);
  const acked = as(decide({ openIncidents: [own({ ...absorbed, status: 'acknowledged', escalateAt: null })] }), 'update');
  assert.deepEqual([acked.change.patch, acked.notify], [{ lastAlertAt: NOW, groupedInto: null, escalationWaits: null }, false]);
  // In a window it stays absorbed, so the notification is not lost.
  const muted = as(decide({ openIncidents: [absorbed], maintenanceWindows: [window(0, NOW + 1, 'svc-api')] }), 'update');
  assert.deepEqual([muted.change.patch, muted.notify], [{ lastAlertAt: NOW }, false]);
});

// Maintenance (N8)

const inWindow = { maintenanceWindows: [window(NOW - 10, NOW + 10, 'svc-api')] };
const rootWindow = { maintenanceWindows: [window(NOW - 10, NOW + 10, 'svc-db')] };

test('maintenance with suppress_alerts: opened with the label, nobody notified, no escalation', () => {
  const o = as(decide(inWindow), 'open');
  assert.deepEqual(
    [o.incident.maintenance, o.incident.lastNotifiedAt, o.incident.lastStepAt, o.incident.escalateAt, o.timers, o.notify],
    [true, null, null, null, [], false],
  );
  assert.deepEqual(o.events, [
    { type: 'opened', at: NOW, actorId: null, data: { checkId: 'chk-1', severity: 'critical', maintenance: true } },
  ]);
  // A new incident is muted whatever the rule for incidents that were opened before the window.
  assert.equal(as(decide({ ...inWindow, ...P({ muteExistingDuringWindow: false }) }), 'open').incident.maintenance, true);
  const label = (startsAt: number, endsAt: number, service = 'svc-api') =>
    as(decide({ maintenanceWindows: [window(startsAt, endsAt, service)] }), 'open').incident.maintenance;
  assert.deepEqual([label(NOW - 5, NOW), label(NOW, NOW + 1), label(NOW - 5, NOW + 5, 'svc-x')], [false, true, false]);
});

test('N8: an alert outside a window and a root that is muted - by the label or by a window - by parameter', () => {
  const run = (groupIntoMutedRoot: RoundParams['groupIntoMutedRoot'], over: Partial<RoundInput>, p: Partial<RoundParams> = {}) =>
    to(decide({ dependency, ...over, ...P({ groupIntoMutedRoot, ...p }) }));
  const label = { openIncidents: [db({ maintenance: true, lastNotifiedAt: null })] };
  assert.deepEqual([run('group', label), run('open_own', label)], ['group inc-db', 'open']);
  const win = { openIncidents: [db()], ...rootWindow };
  assert.deepEqual([run('group', win), run('open_own', win)], ['group inc-db', 'open']);
  // A window that does not mute incidents opened before it leaves the root audible.
  assert.equal(run('open_own', win, { muteExistingDuringWindow: false }), 'group inc-db');
  // An alert that is itself in a window joins a muted root silently in both modes.
  const both = { ...label, ...inWindow };
  assert.deepEqual([run('group', both), run('open_own', both)], ['group inc-db', 'group inc-db']);
});

test('open_own looks past the muted root and does not discard the other live candidates', () => {
  const list = [db({ startedAt: 9 }), disk({ maintenance: true, startedAt: 1 })];
  assert.equal(to(decide({ openIncidents: list, dependency, ...P({ groupIntoMutedRoot: 'open_own' }) })), 'group inc-db');
  assert.equal(to(decide({ openIncidents: list, dependency, ...P({ groupIntoMutedRoot: 'group' }) })), 'group inc-disk');
});

test('N12: a muted root does not silence an own incident that already speaks', () => {
  const p = { ownVsGrouping: 'group_first_absorb_own', groupIntoMutedRoot: 'group' } as const;
  const root = db({ maintenance: true });
  assert.equal(to(decide({ openIncidents: [own(), root], dependency, ...P(p) })), 'update inc-own');
  const already = own({ groupedInto: 'inc-db', escalateAt: null });
  assert.equal(to(decide({ openIncidents: [already, root], dependency, ...P(p) })), 'group inc-db');
  // A muted own incident may join it.
  assert.equal(to(decide({ openIncidents: [own({ maintenance: true }), root], dependency, ...P(p) })), 'group inc-db');
  assert.equal(to(decide({ openIncidents: [own(), root], dependency, ...inWindow, ...P(p) })), 'group inc-db');
  const loud = P({ ...p, muteExistingDuringWindow: false });
  assert.equal(to(decide({ openIncidents: [own(), root], dependency, ...inWindow, ...loud })), 'update inc-own');
});

// Q-16

const raise = (notifyImmediately: boolean) => ({ severityRaise: { mode: 'raise', notifyImmediately } }) as const;
const note = {
  type: 'note',
  at: NOW,
  actorId: null,
  data: { kind: 'severity_raised', from: 'warning', to: 'critical' },
};
const notified = (reason: string) => ({ type: 'notified', at: NOW, actorId: null, data: { reason } });

test('Q-16: ignore keeps the incident as is', () => {
  const o = as(decide({ openIncidents: [own({ severity: 'warning' })] }), 'update');
  assert.deepEqual([o.change.patch, o.change.events, o.notify], [{ lastAlertAt: NOW }, [], false]);
});

test('Q-16: raise on the same incident, quietly or with an immediate notification', () => {
  const list = { openIncidents: [own({ severity: 'warning' })] };
  const quiet = as(decide({ ...list, ...P(raise(false)) }), 'update');
  assert.deepEqual([quiet.change.patch, quiet.change.events, quiet.notify], [{ lastAlertAt: NOW, severity: 'critical' }, [note], false]); // prettier-ignore
  const loud = as(decide({ ...list, ...P(raise(true)) }), 'update');
  assert.deepEqual(loud.change.patch, { lastAlertAt: NOW, severity: 'critical', lastNotifiedAt: NOW });
  assert.deepEqual([loud.change.events, loud.notify], [[note, notified('severity_raised')], true]);
  assert.deepEqual(loud.change.expect, {
    status: 'triggered',
    severity: 'warning',
    maintenance: false,
    groupedInto: null,
    escalationLevel: 0,
    escalateAt: NOW + 100_000,
    escalationWaits: null,
    lastNotifiedAt: 1_000_000,
    lastStepAt: 1_000_000,
  });
  assert.equal(loud.change.incident.severity, 'critical');
});

test('Q-16: a raise happens once, never lowers and never touches an incident that is already critical', () => {
  const p = P(raise(true));
  for (const severity of ['critical', 'warning'] as const) {
    const o = as(decide({ openIncidents: [own()], check: check({ serviceId: 'svc-api', severity }), ...p }), 'update');
    assert.deepEqual([o.change.patch, o.change.events, o.notify], [{ lastAlertAt: NOW }, [], false]);
  }
  const same = as(
    decide({
      openIncidents: [own({ severity: 'warning' })],
      check: check({ serviceId: 'svc-api', severity: 'warning' }),
      ...p,
    }),
    'update',
  );
  assert.deepEqual([same.change.patch, same.notify], [{ lastAlertAt: NOW }, false]);
});

test('N8: a raise that notifies waits for the end of the window and stays a raise; a silent one does not wait', () => {
  const list = { openIncidents: [own({ severity: 'warning' })] };
  const patch = (over: Partial<RoundInput>, p: Partial<RoundParams>) => {
    const o = as(decide({ ...list, ...over, ...P(p) }), 'update');
    return [o.change.patch.severity ?? 'same', o.notify];
  };
  assert.deepEqual(patch(inWindow, raise(true)), ['same', false]);
  assert.deepEqual(patch({}, raise(true)), ['critical', true]); // the next failing round after the window
  assert.deepEqual(patch(inWindow, raise(false)), ['critical', false]);
  assert.deepEqual(patch(inWindow, { ...raise(true), muteExistingDuringWindow: false }), ['critical', true]);
  // A labelled incident has told nobody yet: the lift will tell them about the new severity.
  const labelled = { openIncidents: [own({ severity: 'warning', maintenance: true })] };
  assert.deepEqual(patch(labelled, raise(true)), ['critical', false]);
});

test('N8: a raise of a grouping root respects the window of the check and the window of the root', () => {
  const run = (over: Partial<RoundInput>, p: Partial<RoundParams> = {}) => {
    const o = as(
      decide({ openIncidents: [db({ severity: 'warning' })], dependency, ...over, ...P({ ...raise(true), ...p }) }),
      'group',
    );
    return [o.change.patch.severity ?? 'same', o.notify, o.alert.wake];
  };
  assert.deepEqual(run({}), ['critical', true, 'done']);
  assert.deepEqual(run(inWindow), ['same', false, 'owed']);
  assert.deepEqual(run(rootWindow), ['same', false, 'owed']);
  // The check's own window mutes it always, the root's window only when windows mute existing incidents.
  assert.deepEqual(run(inWindow, { muteExistingDuringWindow: false }), ['same', false, 'owed']);
  assert.deepEqual(run(rootWindow, { muteExistingDuringWindow: false }), ['critical', true, 'done']);
});

test('Q-16: a raise of a grouping root is one notification, not two', () => {
  const o = as(decide({ openIncidents: [db({ severity: 'warning' })], dependency, ...P(raise(true)) }), 'group');
  assert.deepEqual(o.change.events, [groupedEvent, note, notified('severity_raised')]);
  assert.deepEqual([o.change.incident.severity, o.notify, o.alert.wake], ['critical', true, 'done']);
  // A silent raise does not take the notification of Q-28 away.
  const silent = as(decide({ openIncidents: [db({ severity: 'warning' })], dependency, ...P(raise(false)) }), 'group');
  assert.deepEqual(silent.change.events, [groupedEvent, note, notified('critical_in_quiet_root')]);
});

// Q-28 / N1

const wake = (root: Incident, over: Partial<RoundInput> = {}) => {
  const o = as(decide({ openIncidents: [root], dependency, ...over }), 'group');
  return [o.notify, o.alert.expectWake, o.alert.wake];
};

test('N1/Q-28: a critical check that newly failed in a warning or acknowledged root wakes once', () => {
  const o = as(decide({ openIncidents: [db({ severity: 'warning' })], dependency }), 'group');
  assert.deepEqual(o.change.patch, { lastAlertAt: NOW, lastNotifiedAt: NOW });
  assert.deepEqual(o.change.events, [groupedEvent, notified('critical_in_quiet_root')]);
  assert.deepEqual(o.alert, { incidentId: 'inc-db', checkId: 'chk-1', at: NOW, isNew: true, expectWake: null, wake: 'done' });
  assert.deepEqual(wake(db({ status: 'acknowledged' })), [true, null, 'done']);
  // The next failing rounds, and a round that is decided anew after the row was written, are silent.
  const done = { alerts: [row('inc-db', 'done')] };
  assert.deepEqual(wake(db({ severity: 'warning' }), done), [false, 'done', 'done']);
  assert.deepEqual(wake(db({ status: 'acknowledged' }), done), [false, 'done', 'done']);
  // Another check of the same incident is another newly failed check.
  assert.deepEqual(wake(db({ status: 'acknowledged' }), { alerts: [row('inc-db', 'done', 'chk-2')] }), [true, null, 'done']);
});

test("B3/F7: a root whose timer only waits is quiet and carries nobody's alarm - for every mute", () => {
  for (const escalationWaits of ['window', 'deleted_check', 'no_data', 'label', 'grouped'] as const) {
    const root = db({ escalationWaits });
    // A newly failed critical check wakes somebody once.
    assert.deepEqual(wake(root), [true, null, 'done'], escalationWaits);
    // An own critical incident is not absorbed into it; one absorbed before is released.
    assert.deepEqual(ownChange(own(), root), ['unchanged', false, 'done'], escalationWaits);
    assert.deepEqual(ownChange(own({ groupedInto: 'inc-db' }), root), [null, false, 'done'], escalationWaits);
  }
});

test('I4: released by a round, an incident that was lifted while absorbed sends its step 0 and arms the wait after it', () => {
  const never = own({ groupedInto: 'inc-db', lastNotifiedAt: null, lastStepAt: null, escalateAt: NOW + 50_000 });
  const o = as(decide({ openIncidents: [never] }), 'update');
  assert.deepEqual(
    [o.notify, o.change.patch],
    [
      true,
      {
        lastAlertAt: NOW,
        groupedInto: null,
        lastStepAt: NOW,
        escalateAt: NOW + 300_000,
        escalationWaits: null,
        lastNotifiedAt: NOW,
      },
    ],
  );
  assert.deepEqual(
    o.change.events.map((e) => e.data),
    [{ kind: 'released', rootIncidentId: 'inc-db' }, { reason: 'first_notice' }],
  );
  assert.deepEqual(o.change.timers, [
    { kind: 'cancel', incidentId: 'inc-own', name: 'escalate' },
    { kind: 'schedule', incidentId: 'inc-own', name: 'escalate', at: NOW + 300_000, index: 1 },
  ]);
  // Through a root that stopped carrying it, in absorb mode: the group decision carries the own change and notifies.
  const g = as(
    decide({ openIncidents: [never, db({ status: 'acknowledged', escalateAt: null })], dependency, ...absorbOwn }),
    'group',
  );
  assert.deepEqual(
    [g.notify, g.own?.events.map((e) => e.data)],
    [true, [{ kind: 'released', rootIncidentId: 'inc-db' }, { reason: 'first_notice' }]],
  );
  assert.deepEqual(g.own?.expect, {
    status: 'triggered',
    groupedInto: 'inc-db',
    lastNotifiedAt: null,
    lastStepAt: null,
    escalateAt: NOW + 50_000,
  });
  // A broken gap is armed for now and reported.
  const broken = decideRound(input({ openIncidents: [never], escalation: { kind: 'gap', ms: NaN } }));
  assert.deepEqual(broken.status === 'decided' && broken.warnings, ['escalation gap']);
  // No policy: step 0 alone, the old timer is cancelled.
  const noPolicy = as(decide({ openIncidents: [never], escalation: { kind: 'none' } }), 'update');
  assert.deepEqual(
    [noPolicy.change.patch.escalateAt, noPolicy.change.timers],
    [null, [{ kind: 'cancel', incidentId: 'inc-own', name: 'escalate' }]],
  );
  // A raise in the same round is made, but the first notice is the one message.
  const raised = as(decide({ openIncidents: [{ ...never, severity: 'warning' }], ...P(raise(true)) }), 'update');
  assert.deepEqual(
    [raised.change.patch.severity, raised.change.events.filter((e) => e.type === 'notified').map((e) => e.data)],
    ['critical', [{ reason: 'first_notice' }]],
  );
  // A row with a notification or a sent step owes no step 0.
  for (const over of [{ lastNotifiedAt: 5 }, { lastStepAt: 5 }]) {
    const o3 = as(decide({ openIncidents: [{ ...never, ...over }] }), 'update');
    assert.deepEqual([o3.notify, o3.change.patch.lastStepAt], [false, undefined], JSON.stringify(over));
  }
  // Acknowledged or still labelled: no step 0 is owed by the release.
  for (const over of [{ status: 'acknowledged', escalateAt: null }, { maintenance: true }] as const) {
    const o2 = decideRound(input({ openIncidents: [{ ...never, ...over }] }));
    assert.equal(o2.status === 'decided' && 'change' in o2.outcome && o2.outcome.notify, false, JSON.stringify(over));
  }
});

test('F7: a critical root that is not escalating any more (plan ended, or no policy) wakes nobody by itself: once per check', () => {
  assert.deepEqual(wake(db({ escalateAt: null })), [true, null, 'done']);
  assert.deepEqual(wake(db({ escalateAt: null }), { alerts: [row('inc-db', 'done')] }), [false, 'done', 'done']);
  // Still escalating: somebody is being paged for it anyway.
  assert.deepEqual(wake(db({ escalateAt: NOW + 1 })), [false, null, 'done']);
});

test('Q-28: a triggered critical root already wakes somebody; the check does not become "new" when it is acknowledged', () => {
  assert.deepEqual(wake(db()), [false, null, 'done']);
  assert.deepEqual(wake(db({ status: 'acknowledged' }), { alerts: [row('inc-db', 'done')] }), [false, 'done', 'done']);
});

test('Q-28: a warning check wakes nobody, and wakes once when it becomes critical', () => {
  const warning = { check: check({ serviceId: 'svc-api', severity: 'warning' }) };
  assert.deepEqual(wake(db({ status: 'acknowledged' }), warning), [false, null, 'none']);
  assert.deepEqual(wake(db({ severity: 'warning' }), { ...warning, alerts: [row('inc-db', 'none')] }), [false, 'none', 'none']);
  assert.deepEqual(wake(db({ status: 'acknowledged' }), { alerts: [row('inc-db', 'none')] }), [true, 'none', 'done']);
  // Critical before, warning now: nothing is owed for a warning, nothing is forgotten.
  const owed = { ...warning, alerts: [row('inc-db', 'owed')] };
  assert.deepEqual(wake(db({ status: 'acknowledged' }), owed), [false, 'owed', 'owed']);
});

test('N8/Q-28: in a window - of the check or of the root - the notification is owed and made up for after it', () => {
  const acked = db({ status: 'acknowledged' });
  assert.deepEqual(wake(acked, inWindow), [false, null, 'owed']);
  assert.deepEqual(wake(acked, rootWindow), [false, null, 'owed']);
  assert.deepEqual(wake(db({ status: 'acknowledged', maintenance: true })), [false, null, 'owed']);
  const owed = { alerts: [row('inc-db', 'owed')] };
  assert.deepEqual(wake(acked, { ...owed, ...inWindow }), [false, 'owed', 'owed']);
  assert.deepEqual(wake(acked, owed), [true, 'owed', 'done']);
  assert.deepEqual(wake(db(), owed), [false, 'owed', 'done']); // the root became loud: it wakes by itself
  const loud = P({ muteExistingDuringWindow: false });
  assert.deepEqual(wake(acked, { ...rootWindow, ...loud }), [true, null, 'done']);
  assert.deepEqual(wake(acked, { ...inWindow, ...loud }), [false, null, 'owed']);
});

test('Q-28: the rule is about grouped alerts - the own incident is not woken by its own check', () => {
  for (const over of [{ severity: 'warning' }, { status: 'acknowledged', escalateAt: null }] as const) {
    const o = as(decide({ openIncidents: [own(over)] }), 'update');
    assert.deepEqual([o.notify, o.change.patch, o.change.events], [false, { lastAlertAt: NOW }, []]);
  }
});

test('Q-28: a check whose own critical incident already woke somebody is not newly failed in the dependency incident', () => {
  const p = P({ ownVsGrouping: 'group_first_absorb_own' });
  const run = (mine: Incident, over: Partial<RoundInput> = {}) => {
    const o = as(decide({ openIncidents: [mine, db({ status: 'acknowledged' })], dependency, ...p, ...over }), 'group');
    return [o.notify, o.alert.wake];
  };
  assert.deepEqual(run(own()), [false, 'done']);
  // In its own window its chain waits too: the notification is owed, and dropped silently when the chain goes on after it.
  assert.deepEqual(run(own(), inWindow), [false, 'owed']);
  assert.deepEqual(run(own({ severity: 'warning' })), [true, 'done']);
  assert.deepEqual(run(own({ lastNotifiedAt: null })), [true, 'done']);
});

// F1

test('F1: a legal wait of 0 after step 0 opens and arms the timer for now; nothing about escalation stops a round', () => {
  const opened = (escalation: RoundInput['escalation']) => {
    const d = decideRound(input({ escalation }));
    return d.status === 'decided' && d.outcome.action === 'open'
      ? [d.outcome.incident.escalateAt, d.outcome.notify, d.warnings]
      : d;
  };
  assert.deepEqual(opened({ kind: 'gap', ms: 0 }), [NOW, true, []]);
  // The policy could not be loaded: the incident opens anyway, armed for now, so the timer path asks again.
  assert.deepEqual(opened({ kind: 'unknown' }), [NOW, true, []]);
  // A broken wait is armed like "unknown" and reported.
  for (const ms of [NaN, -1, Infinity, 86_400_001])
    assert.deepEqual(opened({ kind: 'gap', ms }), [NOW, true, ['escalation gap']]);
  assert.deepEqual(opened(none as RoundInput['escalation']), [NOW, true, ['escalation gap']]);
  // Closing and updating never read it.
  for (const escalation of [{ kind: 'gap', ms: NaN }, none] as RoundInput['escalation'][]) {
    const close = decideRound(input({ rounds: seq('..'), openIncidents: [incident({ openedRoundAt: null })], escalation }));
    assert.deepEqual(close.status === 'decided' && [close.outcome.action, close.warnings], ['close', []]);
    const update = decideRound(input({ openIncidents: [incident()], escalation }));
    assert.deepEqual(update.status === 'decided' && [update.outcome.action, update.warnings], ['update', []]);
  }
});

// N11

test('N11: every number and enum of the opening parameters is validated, a missing one is a typed error', () => {
  const p = (over: Partial<Record<keyof RoundParams, unknown>>) => ({ params: { ...roundParams(), ...over } as RoundParams });
  const bad: [Partial<RoundInput>, string][] = [
    [{ check: check({ serviceId: '' }) }, 'check.serviceId'],
    [{ check: check({ severity: none as 'warning' }) }, 'check.severity'],
    [{ newIncidentId: '' }, 'newIncidentId'],
    [{ dependency: { kind: none as 'graph', dependsOn: new Map() } }, 'dependency.kind'],
    [p({ severityRaise: { mode: none } }), 'params.severityRaise'],
    [p({ severityRaise: { mode: 'raise' } }), 'params.severityRaise'],
    [p({ ownVsGrouping: 'group_first' }), 'params.ownVsGrouping'],
    [p({ ownVsGrouping: none }), 'params.ownVsGrouping'],
    [p({ groupIntoMutedRoot: none }), 'params.groupIntoMutedRoot'],
    [p({ muteExistingDuringWindow: none }), 'params.muteExistingDuringWindow'],
    [p({ groupThroughHealthyService: none }), 'params.groupThroughHealthyService'],
  ];
  // Whatever the round says: a broken configuration is found before the incident, not during it.
  for (const rounds of [seq('FF'), seq('..'), seq('xx')]) {
    for (const [over, field] of bad) {
      assert.deepEqual(decideRound(input({ rounds, ...over })), { status: 'invalid', field }, field);
    }
  }
});

test('grouping details: depth, rings of absorbed incidents, a caller that names the own incident', () => {
  assert.deepEqual([...transitiveDependencies(graph, 'svc-api')].sort(), ['svc-db', 'svc-disk']);
  // The candidate leads into a ring it is not a part of: the search ends.
  const ring = [db({ groupedInto: 'inc-disk' }), disk({ groupedInto: 'inc-x' })];
  const x = incident({ id: 'inc-x', rootCheckId: 'chk-x', rootServiceId: 'svc-x', groupedInto: 'inc-disk' });
  assert.equal(decide({ openIncidents: [...ring, x], dependency }).action, 'group');
  const named = { kind: 'resolved', rootIncidentId: 'inc-own' } as const;
  const list = [own({ groupedInto: 'inc-disk', escalateAt: null }), disk()];
  assert.equal(
    to(decide({ openIncidents: list, dependency: named, ...P({ ownVsGrouping: 'group_first_absorb_own' }) })),
    'update inc-own',
  );
});

test('Q-28: a window does not make a notification that was sent owed again', () => {
  assert.deepEqual(wake(db({ status: 'acknowledged' }), { alerts: [row('inc-db', 'done')], ...inWindow }), [
    false,
    'done',
    'done',
  ]);
});
