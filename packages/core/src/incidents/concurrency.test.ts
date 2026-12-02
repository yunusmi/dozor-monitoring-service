// N9: two decisions made from one snapshot, for every ordered pair of actions. The first one commits; the second one either
// still holds or conflicts, and after a conflict it is decided again from the fresh row.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledge, resolve } from './fsm.ts';
import { decideMaintenanceLift } from './maintenance.ts';
import { decideRepeatNotification } from './notify.ts';
import { escalate } from './escalation.ts';
import type { EscalateInput } from './escalation.ts';
import {
  check,
  escalateInput,
  escalateParams,
  flapParams,
  incident,
  quorumParams,
  repeatInput,
  round,
  roundParams,
  scope,
  Store,
  txOfEscalation,
  txOfRound,
  window,
} from './fixtures.ts';
import type { Sent, Tx } from './fixtures.ts';
import { decideRound } from './round.ts';
import type { RoundInput } from './round.ts';
import type { Incident } from './types.ts';

const AT = 2_000_000;
const ID = 'inc-1';
type Action = (store: Store) => Tx | null;

const cursorOf = (store: Store, checkId: string) => ({
  lastRoundAt: store.cursors.get(`${checkId}/prod`) ?? null,
  closedRoundAt: null,
});
const alertsOf = (store: Store) =>
  [...store.alerts].map(([k, wake]) => ({ incidentId: k.split('/')[0] ?? '', checkId: k.split('/')[1] ?? '', wake }));

function roundOf(store: Store, spec: string, over: Partial<RoundInput>): Tx | null {
  const c = over.check ?? check();
  const input: RoundInput = {
    at: AT,
    check: c,
    rounds: [round(AT - 1000, spec)],
    quorum: quorumParams(),
    flap: flapParams({ n: 1, m: 1 }),
    cursor: cursorOf(store, c.id),
    openIncidents: store.open(),
    alerts: alertsOf(store),
    dependency: { kind: 'graph', dependsOn: new Map([['svc-api', ['svc-1']], ['svc-1', ['svc-db']]]) }, // prettier-ignore
    maintenanceWindows: [],
    newIncidentId: 'inc-new',
    escalation: { kind: 'gap', ms: 300_000 },
    params: roundParams(),
    ...over,
  };
  return txOfRound(decideRound(input), AT);
}

const sent = (reason: string): Sent[] => [{ at: AT, incidentId: ID, reason }];
const rootOf = (s: Store, i: Incident): Incident | null =>
  i.groupedInto === null ? null : (s.incidents.get(i.groupedInto) ?? null);
const esc = (s: Store, over: Partial<EscalateInput>): Tx | null => {
  const i = s.get(ID);
  return txOfEscalation(
    escalate(
      i,
      escalateInput({
        at: AT,
        root: rootOf(s, i),
        step: { index: i.escalationLevel + 1, afterMs: 300_000, gapMs: 600_000 },
        ...over,
      }),
    ),
    AT,
  );
};
const api = (id: string) => ({ check: check({ id, serviceId: 'svc-api' }) });
const raise = { severityRaise: { mode: 'raise', notifyImmediately: true } } as const;

const ACTIONS: Record<string, Action> = {
  ack: (s) => {
    const r = acknowledge(s.get(ID), { at: AT, actorId: 'u1' });
    return r.kind === 'changed' ? { changes: [r] } : null;
  },
  resolve: (s) => {
    const r = resolve(s.get(ID), { at: AT, actorId: 'u1', reason: 'manual', ackOnResolve: 'leave_null', roundAt: null });
    return r.kind === 'changed' ? { changes: [r] } : null;
  },
  close: (s) => roundOf(s, '...', {}),
  repeat: (s) => {
    const d = decideRepeatNotification(s.get(ID), repeatInput({ at: AT, root: rootOf(s, s.get(ID)) }));
    return d.status === 'notify' ? { changes: [d.change], sent: sent('repeat') } : null;
  },
  timer: (s) => esc(s, {}),
  manual: (s) =>
    esc(s, {
      trigger: { kind: 'manual', actorId: 'u2' },
      params: escalateParams({ manualWhenAcknowledged: 'allow', manualWhileMuted: 'allow' }),
    }),
  rearm: (s) => esc(s, { mute: scope([window(AT - 1, AT + 1000)]) }),
  stop: (s) => esc(s, { step: null }),
  lift: (s) => {
    const r = decideMaintenanceLift({
      at: AT,
      incident: s.get(ID),
      stillFailing: true,
      mute: scope(),
      escalation: { kind: 'gap', ms: 300_000 },
      params: { onWindowEnd: 'lift_and_notify' },
    });
    return r.kind === 'changed' ? { changes: [r], sent: r.notify ? sent('maintenance_ended') : [] } : null;
  },
  touch: (s) => roundOf(s, 'FFF', {}),
  raise: (s) => roundOf(s, 'FFF', { params: roundParams(raise) }),
  wakeA: (s) => roundOf(s, 'FFF', api('chk-a')),
  wakeB: (s) => roundOf(s, 'FFF', api('chk-b')),
  raiseByA: (s) => roundOf(s, 'FFF', { ...api('chk-a'), params: roundParams(raise) }),
  absorb: (s) => roundOf(s, 'FFF', { params: roundParams({ ownVsGrouping: 'group_first_absorb_own' }) }),
};

const db = incident({ id: 'inc-db', rootCheckId: 'chk-db', rootServiceId: 'svc-db', startedAt: 1, escalateAt: 1_500_000 });
const base = incident({ severity: 'warning', escalateAt: 1_300_000 });
const SNAPSHOTS: Record<string, readonly Incident[]> = {
  triggered: [base],
  'triggered, critical': [{ ...base, severity: 'critical' }],
  acknowledged: [{ ...base, status: 'acknowledged', ackedAt: 1_100_000, ackedBy: 'u0', escalateAt: null }],
  labelled: [{ ...base, maintenance: true, escalateAt: null, lastNotifiedAt: null }],
  'next to a failed dependency': [base, db],
  absorbed: [{ ...base, groupedInto: 'inc-db' }, db],
};

const NOTIFIES = ['repeat', 'timer', 'manual', 'lift', 'raise', 'wakeA', 'wakeB', 'raiseByA'];
const sendsTo = (tx: Tx): boolean => (tx.sent ?? []).some((s) => s.incidentId === ID && s.reason !== 'recovery');

for (const [name, rows] of Object.entries(SNAPSHOTS)) {
  test(`two concurrent decisions from one snapshot (${name}): every pair of actions`, () => {
    let pairs = 0;
    for (const [a, first] of Object.entries(ACTIONS)) {
      for (const [b, second] of Object.entries(ACTIONS)) {
        const store = new Store(rows);
        const txA = first(store);
        const txB = second(store);
        if (txA === null || txB === null) continue;
        pairs += 1;
        const label = `${a} then ${b}`;
        assert.equal(store.commit(txA), true, `${label}: the first decision of a snapshot always commits`);
        assert.deepEqual(store.problems(), [], label);
        const afterA = store.get(ID);
        const held = store.commit(txB);
        assert.deepEqual(store.problems(), [], label);

        const touchesRow = (tx: Tx): boolean => (tx.changes ?? []).some((c) => c.incidentId === ID);
        if (touchesRow(txB)) {
          // Nothing is ever applied to a resolved row.
          if (afterA.status === 'resolved') assert.equal(held, false, `${label}: applied to a resolved incident`);
          // An ack and a resolve are only ever stopped by another status change, whatever else happened.
          if ((b === 'ack' || b === 'resolve') && afterA.status === rows[0]?.status) {
            assert.equal(held, true, `${label}: the ${b} was lost`);
          }
          // Two notifications are never sent from one snapshot: the second one is decided anew.
          if (sendsTo(txA) && sendsTo(txB)) assert.equal(held, false, `${label}: two notifications from one snapshot`);
          // After an ack nothing that was decided for an unacknowledged incident may be sent.
          if (a === 'ack' && sendsTo(txB)) assert.equal(held, false, `${label}: sent after the ack`);
          if (afterA.groupedInto !== rows[0]?.groupedInto && sendsTo(txB))
            assert.equal(held, false, `${label}: sent although the speaker changed`);
        }
        if (held) continue;

        // Reload and decide again: it always succeeds at once and the rules still hold.
        const again = second(store);
        if (again !== null) assert.equal(store.commit(again), true, `${label}: decided again`);
        assert.deepEqual(store.problems(), [], label);
        const end = store.get(ID);
        if (a === 'ack') assert.deepEqual([end.ackedBy, end.escalateAt], ['u1', null], label);
        // Too late for an ack: a typed error, not a silent loss.
        if (b === 'ack') assert.deepEqual([again, end.status], [null, a === 'ack' ? 'acknowledged' : 'resolved'], label);
        if (a === 'ack' && (b === 'timer' || b === 'repeat'))
          assert.equal(again, null, `${label}: nobody is woken after the ack`);
        if (a === 'timer' && b === 'timer') assert.equal(again?.sent?.length ?? 0, 0, `${label}: the step was sent twice`);
        if (a === 'repeat' && b === 'repeat') assert.equal(again, null, `${label}: the repeat was sent twice`);
        // N1: two different newly failed checks are two notifications, the same check decided twice is one.
        if (a.startsWith('wake') && b.startsWith('wake') && sendsTo(txA)) {
          const n = store.sent.filter((s) => s.reason === 'critical_in_quiet_root').length;
          assert.equal(n, a === b ? 1 : 2, label);
        }
      }
    }
    assert.ok(pairs > 20, `${pairs} pairs`);
  });
}

test('the pairs are not vacuous: every action is possible in some snapshot, every notifying one notifies in one', () => {
  for (const [name, action] of Object.entries(ACTIONS)) {
    const txs = Object.values(SNAPSHOTS).map((rows) => action(new Store(rows)));
    assert.ok(
      txs.some((t) => (t?.changes ?? []).some((c) => c.incidentId === ID)),
      name,
    );
    assert.equal(
      txs.some((t) => t !== null && sendsTo(t)),
      // A release sends nothing by itself (F3).
      NOTIFIES.includes(name),
      name,
    );
  }
});

test('a redelivered round, two workers with the same round, and two workers that open the same incident', () => {
  const failing: Partial<RoundInput> = {};
  const store = new Store();
  const a = roundOf(store, 'FFF', failing) ?? {};
  const b = roundOf(store, 'FFF', failing) ?? {};
  assert.deepEqual([store.commit(a), store.commit(b)], [true, false]);
  assert.equal(roundOf(store, 'FFF', failing), null); // decided again: stale
  assert.equal(store.sent.length, 1);
  // Without the cursor the unique index still lets only one of them in.
  const other = new Store();
  const strip = (tx: Tx): Tx => ({ insert: tx.insert ?? incident(), sent: tx.sent ?? [] });
  assert.deepEqual([other.commit(strip(a)), other.commit(strip(b))], [true, false]);
});

test('two checks that depend on each other cannot absorb each other at the same time', () => {
  const ring = new Map([['svc-1', ['svc-db']], ['svc-db', ['svc-1']]]); // prettier-ignore
  const store = new Store([{ ...base, severity: 'critical' }, db]);
  const absorb = (c: ReturnType<typeof check>) =>
    roundOf(store, 'FFF', {
      check: c,
      dependency: { kind: 'graph', dependsOn: ring },
      params: roundParams({ ownVsGrouping: 'group_first_absorb_own' }),
    });
  const one = absorb(check());
  const two = absorb(check({ id: 'chk-db', serviceId: 'svc-db' }));
  assert.equal(one?.changes?.length, 2);
  assert.equal(two?.changes?.length, 2);
  assert.deepEqual([store.commit(one ?? {}), store.commit(two ?? {})], [true, false]);
  assert.equal(store.commit(absorb(check({ id: 'chk-db', serviceId: 'svc-db' })) ?? {}), true);
  assert.deepEqual([store.get(ID).groupedInto, store.get('inc-db').groupedInto], ['inc-db', null]);
});
