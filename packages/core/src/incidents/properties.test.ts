// Properties over random rounds, random stories and every parameter that remains. Deterministic: seeded random numbers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  check,
  flapParams,
  incident,
  quorumParams,
  random,
  round,
  roundParams,
  txOfEscalation,
  txOfRound,
  window,
  World,
} from './fixtures.ts';
import type { WorldConfig } from './fixtures.ts';
import type { FlapParams } from './flapping.ts';
import { acknowledge } from './fsm.ts';
import type { AlertWake, OpenParams } from './opening.ts';
import type { QuorumParams, Round } from './quorum.ts';
import { carriesFor } from './grouping.ts';
import { decideRound } from './round.ts';
import type { RoundInput, RoundParams } from './round.ts';
import type { Incident } from './types.ts';

type Rng = () => number;
const pick = <T>(rnd: Rng, ...list: readonly T[]): T => {
  const v = list[Math.floor(rnd() * list.length)];
  if (v === undefined) throw new Error('empty list');
  return v;
};
const bool = (rnd: Rng): boolean => rnd() < 0.5;
const spec = (rnd: Rng, n: number, marks: string): string => Array.from({ length: n }, () => pick(rnd, ...marks)).join('');

const raises: readonly OpenParams['severityRaise'][] = [
  { mode: 'ignore' },
  { mode: 'raise', notifyImmediately: true },
  { mode: 'raise', notifyImmediately: false },
];

const randomParams = (rnd: Rng): RoundParams => ({
  severityRaise: pick(rnd, ...raises),
  ownVsGrouping: pick(rnd, 'own_first', 'group_first_absorb_own', 'group_first_keep_own'),
  groupIntoMutedRoot: pick(rnd, 'group', 'open_own'),
  muteExistingDuringWindow: bool(rnd),
  groupThroughHealthyService: bool(rnd),
  unconfirmedCountsAs: pick(rnd, 'ok', 'skip', 'fail'),
  windowAfterClose: pick(rnd, 'restart', 'keep'),
  recoveryForMaintenance: bool(rnd),
  ackOnResolve: pick(rnd, 'leave_null', 'set_resolved_at'),
});
const ALL_READINGS = ['too_few_or_could_confirm', 'could_confirm', 'not_counted'] as const;
// The readings of Q-55 under which a missing location never makes a round healthy.
const MONOTONE = ['too_few_or_could_confirm', 'could_confirm'] as const;
const randomQuorum = (rnd: Rng, readings: readonly QuorumParams['whenSilent'][] = ALL_READINGS): QuorumParams => ({
  minLocations: pick(rnd, 1, 2, 3),
  underProvisioned: pick(rnd, 'block', 'use_available'),
  agentWithClouds: pick(rnd, 'confirms_alone', 'counts_as_location', 'never_confirms'),
  whenSilent: pick(rnd, ...readings),
});
const randomFlap = (rnd: Rng): FlapParams => {
  const n = pick(rnd, 1, 2, 3);
  return { n, m: n + pick(rnd, 0, 1, 2), window: pick(rnd, 'lastM', 'consecutive') };
};

// The rule of Q-43 written down a second time, independently of quorum.ts: is the failure confirmed by these marks?
function confirmedBy(clouds: string, agents: string, q: QuorumParams): boolean {
  const count = (s: string, c: string): number => s.split(c).length - 1;
  const [cf, af] = [count(clouds, 'F'), count(agents, 'F')];
  if (clouds === '') return af > 0;
  if (q.agentWithClouds === 'confirms_alone' && af > 0) return true;
  const voters = q.agentWithClouds === 'counts_as_location' ? clouds.length + agents.length : clouds.length;
  const failing = q.agentWithClouds === 'counts_as_location' ? cf + af : cf;
  if (voters < q.minLocations) return q.underProvisioned === 'use_available' && failing === voters;
  return failing >= q.minLocations;
}

test('N4: a round that confirms the failure never closes, a round that closes never opens - random rounds, all parameters', () => {
  const rnd = random(4);
  const seen = new Map<string, number>();
  for (let n = 0; n < 10_000; n++) {
    const clouds = spec(rnd, pick(rnd, 0, 1, 2, 3, 4), 'FFF...x?');
    const agents = spec(rnd, clouds === '' ? pick(rnd, 1, 2) : pick(rnd, 0, 0, 1, 2), 'FF..x?o');
    const history = Array.from({ length: 4 }, (_, i) =>
      round(1000 * (i + 1), `${spec(rnd, clouds.length, 'FF.x')}|${spec(rnd, agents.length, 'F.x')}`),
    );
    const mine = incident({ openedRoundAt: pick(rnd, 1000, null), severity: pick(rnd, 'warning', 'critical') });
    const root = incident({ id: 'inc-db', rootCheckId: 'chk-db', rootServiceId: 'svc-db' });
    const quorum = randomQuorum(rnd);
    const input: RoundInput = {
      at: 1_000_000,
      check: check({ severity: pick(rnd, 'warning', 'critical') }),
      rounds: [...history, round(5000, `${clouds}|${agents}`)],
      quorum,
      flap: randomFlap(rnd),
      cursor: { lastRoundAt: pick(rnd, null, 4000), closedRoundAt: pick(rnd, null, 2000) },
      openIncidents: [mine, root].filter(() => bool(rnd)),
      alerts: [],
      dependency: { kind: 'graph', dependsOn: new Map([['svc-1', ['svc-db']]]) },
      maintenanceWindows: bool(rnd) ? [window(0, 2_000_000)] : [],
      newIncidentId: 'inc-new',
      escalation: { kind: 'gap', ms: pick(rnd, 0, 300_000) },
      params: randomParams(rnd),
    };
    const d = decideRound(input);
    assert.ok(d.status === 'decided', JSON.stringify(d));
    const action = d.outcome.action;
    const confirmed = confirmedBy(clouds, agents.replaceAll('o', 'x'), quorum);
    const label = `${clouds}|${agents} ${JSON.stringify(quorum)} -> ${action}`;
    if (confirmed) assert.ok(action !== 'close', label);
    else assert.ok(action === 'close' || action === 'none', label);
    if (!confirmed && d.judged.verdict === 'ok') assert.ok(!`${clouds}|${agents}`.includes('F'), label);
    assert.equal(d.judged.verdict === 'fail', confirmed, label);
    seen.set(action, (seen.get(action) ?? 0) + 1);
  }
  for (const action of ['open', 'update', 'group', 'close', 'none']) assert.ok((seen.get(action) ?? 0) > 150, action);
});

test('N4: no oscillation with a constant set of failing locations, whoever fails to report', () => {
  const rnd = random(7);
  let opened = 0;
  for (let n = 0; n < 500; n++) {
    const clouds = spec(rnd, pick(rnd, 0, 1, 2, 3, 4), 'F.');
    const agents = spec(rnd, clouds === '' ? pick(rnd, 1, 2) : pick(rnd, 0, 1), 'F.');
    const quorum = randomQuorum(rnd, MONOTONE);
    const world = new World({ checks: [check()], params: randomParams(rnd), quorum, flap: randomFlap(rnd) });
    let opens = 0;
    for (let i = 1; i <= 40; i++) {
      // A location may be silent or without data, an agent may be offline; it never reports anything else than its state.
      const hide = (s: string, marks: string): string => [...s].map((c) => (rnd() < 0.3 ? pick(rnd, ...marks) : c)).join('');
      const at = i * 30_000;
      const d = world.onRound('chk-1', round(at, `${hide(clouds, 'x?')}|${hide(agents, 'x?o')}`), at + 10_000);
      assert.ok(d.status === 'decided');
      const label = `${clouds}|${agents} ${JSON.stringify(quorum)}`;
      assert.notEqual(d.outcome.action, 'close', label);
      if (d.outcome.action === 'open') opens += 1;
    }
    assert.ok(opens <= 1, `${opens} incidents`);
    if (!confirmedBy(clouds, agents, quorum)) assert.equal(opens, 0);
    opened += opens;
  }
  assert.ok(opened > 150, String(opened));
});

test('N4: an incident of a confirmed failure closes on the first round that does not confirm it, and only once', () => {
  const rnd = random(11);
  for (let n = 0; n < 500; n++) {
    const quorum = { ...randomQuorum(rnd), underProvisioned: 'use_available' } as const;
    const world = new World({ checks: [check()], params: randomParams(rnd), quorum, flap: randomFlap(rnd) });
    const actions: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const d = world.onRound('chk-1', round(i * 30_000, i <= 8 ? 'FFF' : '...'), i * 30_000 + 1);
      assert.ok(d.status === 'decided');
      if (['open', 'close'].includes(d.outcome.action)) actions.push(`${d.outcome.action}@${i > 8 ? 'ok' : 'fail'}`);
      if (i === 9) assert.deepEqual(actions, ['open@fail', 'close@ok']);
    }
    assert.deepEqual(actions, ['open@fail', 'close@ok']);
    assert.equal(world.count('recovery'), world.count('opened'));
  }
});

// A random story: three checks of which two depend on the third, random failures, partial rounds, windows, acks, manual
// escalations and resolutions, late timers, redelivered rounds and decisions.
function story(seed: number): { world: World; config: WorldConfig; acks: number } {
  const rnd = random(seed);
  const params = randomParams(rnd);
  const at0 = 1_000_000;
  const start = at0 + Math.floor(rnd() * 900_000);
  const config: WorldConfig = {
    checks: [
      check({ id: 'db', serviceId: 'svc-db' }),
      check({ id: 'api', serviceId: 'svc-api', severity: pick(rnd, 'warning', 'critical') }),
      check({ id: 'web', serviceId: 'svc-web' }),
    ],
    params,
    flap: randomFlap(rnd),
    dependsOn: new Map([
      ['svc-api', ['svc-db']],
      ['svc-web', ['svc-api']],
    ]),
    windows: bool(rnd) ? [window(start, start + 300_000, pick(rnd, 'svc-db', 'svc-api', 'svc-web'))] : [],
    gapsMs: [pick(rnd, 0, 60_000, 300_000), 120_000, 0, 60_000],
    escalate: {
      muteExistingDuringWindow: params.muteExistingDuringWindow,
      manualWhenAcknowledged: pick(rnd, 'allow', 'refuse'),
      manualWhileMuted: pick(rnd, 'allow', 'refuse'),
    },
    repeat: {
      muteExistingDuringWindow: params.muteExistingDuringWindow,
      repeatWhenAcknowledged: bool(rnd),
      cooldownMs: { warning: 900_000, critical: 300_000 },
    },
  };
  const world = new World(config);
  const failing = new Map<string, boolean>();
  let acks = 0;
  for (let i = 0; i < 60; i++) {
    const at = at0 + i * 30_000;
    for (const c of config.checks) {
      if (rnd() < 0.12) failing.set(c.id, !(failing.get(c.id) ?? false));
      const marks = failing.get(c.id) === true ? pick(rnd, 'FFF', 'FF.', 'FFx', 'F.x') : pick(rnd, '...', 'F..', '..x', 'xxx');
      const r = round(at, marks);
      world.onRound(c.id, r, at + 10_000);
      if (rnd() < 0.3) assert.equal(world.onRound(c.id, r, at + 11_000).status, 'stale');
    }
    if (rnd() < 0.9) world.fireTimers(at + 12_000);
    const open = world.store.open();
    if (open.length > 0 && rnd() < 0.15) {
      const id = pick(rnd, ...open).id;
      const action = pick(rnd, 'ack', 'manual', 'resolve', 'early timer');
      if (action === 'ack') {
        const before = world.store.get(id).status;
        world.ack(id, at + 15_000);
        assert.notEqual(world.store.get(id).status, 'triggered', 'an ack is never lost');
        if (before === 'triggered') acks += 1;
      } else if (action === 'manual') world.escalate(id, at + 15_000, { kind: 'manual', actorId: 'u1' });
      else if (action === 'resolve') world.resolveManually(id, at + 15_000);
      else world.escalate(id, at + 15_000);
    }
    assert.deepEqual(world.store.problems(), [], `seed ${seed}, step ${i}`);
    checkNothingLost(world, config, `seed ${seed}, step ${i}`);
  }
  // Afterwards, outside every window, everything fails: nobody stays unheard, whatever happened before.
  const lastAt = at0 + 4_000_000;
  for (let i = 0; i < 4; i++) {
    for (const c of config.checks) {
      const d = world.onRound(c.id, round(lastAt + i * 30_000, 'FFF'), lastAt + i * 30_000 + 10_000);
      if (i < 3) continue;
      const label = `seed ${seed}, ${c.id}: ${JSON.stringify(d)}`;
      assert.ok(d.status === 'decided', label);
      assert.ok(d.outcome.action === 'update' || d.outcome.action === 'group', label);
      const speaker = world.store.get(d.outcome.change.incidentId);
      assert.deepEqual([speaker.maintenance, speaker.groupedInto, speaker.lastNotifiedAt === null], [false, null, false], label);
      // F2: whatever is absorbed is absorbed into something that pages somebody and will page further.
      for (const i of world.store.open().filter((x) => x.groupedInto !== null && x.status === 'triggered')) {
        assert.ok(carriesFor(world.rootOf(i), i, false), `${label}: ${i.id} is silenced by ${i.groupedInto}`);
      }
      if (c.severity === 'critical') assert.equal(d.outcome.alert.wake, 'done', label);
    }
    checkNothingLost(world, config, `seed ${seed}, end`);
  }
  return { world, config, acks };
}

// N3: an incident that still has steps to send has a timer, unless it is acknowledged, labelled or absorbed.
function checkNothingLost(world: World, config: WorldConfig, label: string): void {
  for (const i of world.store.open()) {
    if (i.status !== 'triggered' || i.maintenance || i.groupedInto !== null) continue;
    const left = (config.gapsMs?.length ?? 0) - i.escalationLevel;
    if (left > 0) assert.notEqual(i.escalateAt, null, `${label}: ${i.id} lost its timer at step ${i.escalationLevel}`);
  }
}

test('random stories: invariants hold, escalations are never lost, nobody is woken twice for one thing', () => {
  const total = new Map<string, number>();
  let acks = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const s = story(seed);
    acks += s.acks;
    const { store } = s.world;
    for (const x of store.sent) total.set(x.reason, (total.get(x.reason) ?? 0) + 1);
    for (const i of store.incidents.values()) {
      const events = store.events.filter((e) => e.incidentId === i.id);
      // Every step of the plan is sent at most once.
      const steps = events.filter((e) => e.type === 'escalated').map((e) => e.data['index']);
      assert.deepEqual(steps, steps.map((_, n) => n + 1), `seed ${seed}`); // prettier-ignore
      // N1: at most one notification per check of the incident (Q-28), raises included.
      const woken = events.filter((e) => e.type === 'notified' && e.data['reason'] === 'critical_in_quiet_root').length;
      const alerts = [...store.alerts].filter(([k]) => k.startsWith(`${i.id}/`)).length;
      assert.ok(woken <= Math.max(0, alerts - 1), `seed ${seed}: ${woken} wakes of ${alerts} checks`);
      // Opened once, resolved at most once, acknowledged at most once.
      const count = (type: string): number => events.filter((e) => e.type === type).length;
      assert.deepEqual([count('opened'), count('resolved') <= 1, count('acked') <= 1], [1, true, true]);
      // Between two repeats there is at least the cooldown.
      const notifiedAt = events.filter((e) => e.type === 'notified');
      notifiedAt.forEach((e, n) => {
        const before = notifiedAt[n - 1];
        if (e.data['reason'] === 'repeat' && before !== undefined) assert.ok(e.at - before.at >= 300_000);
      });
      // A recovery is sent only for a record that was closed.
      const recovered = store.sent.filter((x) => x.reason === 'recovery' && x.incidentId === i.id).length;
      assert.ok(recovered <= (i.status === 'resolved' ? 1 : 0));
    }
  }
  // Not vacuous: everything the engine can say was said.
  for (const reason of [
    'opened',
    'repeat',
    'escalation',
    'recovery',
    'critical_in_quiet_root',
    'maintenance_ended',
    'severity_raised',
  ]) {
    assert.ok((total.get(reason) ?? 0) > 10, `${reason}: ${total.get(reason)}`);
  }
  assert.ok(acks > 100);
});

test('every decision committed twice is refused the second time, and decided again it sends nothing more', () => {
  const rnd = random(21);
  let refused = 0;
  for (let n = 0; n < 300; n++) {
    const params = { ...randomParams(rnd), ownVsGrouping: 'own_first' } as const;
    const config: WorldConfig = {
      checks: [check({ serviceId: 'svc-api' })],
      params,
      flap: { n: 1, m: 1 },
      gapsMs: [60_000, 60_000],
    };
    const world = new World({ ...config, dependsOn: new Map([['svc-api', ['svc-1']]]) });
    const status = pick(rnd, 'triggered', 'acknowledged');
    const root = incident({
      rootCheckId: 'chk-db',
      status,
      severity: pick(rnd, 'warning', 'critical'),
      escalateAt: status === 'triggered' ? 1_300_000 : null,
    });
    if (bool(rnd)) world.store.put(root);
    const input = world.roundInput('chk-1', [round(2_000_000, 'FFF')], 2_000_010);
    const tx = txOfRound(decideRound(input), 2_000_010);
    assert.ok(tx !== null);
    assert.equal(world.store.commit(tx), true);
    const before = world.store.sent.length;
    assert.equal(world.store.commit(tx), false);
    refused += 1;
    assert.equal(world.onRound('chk-1', round(2_000_000, 'FFF'), 2_000_020).status, 'stale');
    assert.equal(world.store.sent.length, before);
  }
  assert.equal(refused, 300);
});

// N1 as the review found it: a run every 30 s for 5 minutes.
test('N1: ten failing runs of two checks in a quiet root are two notifications, for every parameter', () => {
  const rnd = random(31);
  for (let n = 0; n < 200; n++) {
    const params = { ...randomParams(rnd), severityRaise: { mode: 'ignore' }, muteExistingDuringWindow: true } as const;
    const world = new World({
      checks: [check({ id: 'a', serviceId: 'svc-a' }), check({ id: 'b', serviceId: 'svc-b' })],
      params,
      flap: { n: 1, m: 1 },
      dependsOn: new Map([
        ['svc-a', ['svc-1']],
        ['svc-b', ['svc-1']],
      ]),
      repeat: { repeatWhenAcknowledged: false, cooldownMs: { warning: 3_600_000, critical: 3_600_000 } },
      windows: bool(rnd) ? [window(0, 1_000_000 + pick(rnd, 0, 100_000, 200_000), pick(rnd, 'svc-a', 'svc-1'))] : [],
      escalate: {},
    });
    const root: Partial<Incident> = bool(rnd) ? { status: 'acknowledged', ackedAt: 1, ackedBy: 'u0' } : { severity: 'warning' };
    world.store.put(incident({ rootCheckId: 'root', lastNotifiedAt: 1_000_000, ...root }));
    for (let i = 1; i <= 10; i++) {
      for (const id of ['a', 'b']) {
        const at = 1_000_000 + i * 30_000;
        world.onRound(id, round(at, 'FFF'), at + 1);
        world.onRound(id, round(at, 'FFF'), at + 2); // redelivered
      }
    }
    if (params.groupIntoMutedRoot === 'group') assert.equal(world.count('critical_in_quiet_root', 'inc-1'), 2);
    else assert.ok(world.count('critical_in_quiet_root', 'inc-1') <= 2);
    assert.ok(world.store.sent.length <= 4, JSON.stringify(world.store.sent));
  }
});

test('an ack decided before a burst of other changes is never lost', () => {
  const rnd = random(41);
  for (let n = 0; n < 200; n++) {
    const world = new World({ checks: [check()], flap: { n: 1, m: 1 }, gapsMs: [60_000, 60_000, 60_000] });
    world.onRound('chk-1', round(1_000_000, 'FFF'), 1_000_001);
    const ack = acknowledge(world.store.get('inc-1'), { at: 1_500_000, actorId: 'u1' });
    for (let i = 1; i <= 4; i++) {
      const at = 1_000_000 + i * 60_000;
      if (bool(rnd)) world.onRound('chk-1', round(at, 'FFF'), at);
      if (bool(rnd)) world.fireTimers(at + 5000);
      if (bool(rnd)) world.repeat('inc-1', at + 7000);
    }
    assert.ok(ack.kind === 'changed');
    assert.equal(world.store.commit({ changes: [ack] }), true);
    assert.deepEqual([world.store.get('inc-1').ackedBy, world.store.get('inc-1').escalateAt], ['u1', null]);
    const before = world.store.sent.length;
    world.fireTimers(99_000_000);
    const late = world.escalate('inc-1', 99_000_000);
    assert.equal(txOfEscalation(late, 99_000_000), null);
    assert.equal(world.store.sent.length, before);
    assert.deepEqual(world.store.problems(), []);
  }
});

// The order in which the results arrive must not matter, only what they are.
test('the arrival order of results and a late duplicate do not change the decision', () => {
  const rnd = random(51);
  for (let n = 0; n < 500; n++) {
    const base = round(1000, spec(rnd, 4, 'F.x'));
    const shuffled: Round = {
      ...base,
      results: [...base.results, ...base.results.filter(() => bool(rnd))]
        .map((r) => ({ r, k: rnd() }))
        .sort((a, b) => a.k - b.k)
        .map(({ r }) => r),
    };
    const run = (r: Round) =>
      decideRound({
        at: 100_000,
        check: check(),
        rounds: [r],
        quorum: quorumParams({ minLocations: 2 }),
        flap: flapParams({ n: 1, m: 1 }),
        cursor: { lastRoundAt: null, closedRoundAt: null },
        openIncidents: [],
        alerts: [] as { incidentId: string; checkId: string; wake: AlertWake }[],
        dependency: { kind: 'resolved', rootIncidentId: null },
        maintenanceWindows: [],
        newIncidentId: 'x',
        escalation: { kind: 'none' },
        params: roundParams(),
      });
    assert.deepEqual(run(shuffled), run(base));
  }
});
