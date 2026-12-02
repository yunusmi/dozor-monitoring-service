import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incident, scope, window } from './fixtures.ts';
import { decideMaintenanceLift, isSuppressedByMaintenance, isSuppressedForServices, mutedUntil } from './maintenance.ts';
import type { LiftParams, MuteScope } from './maintenance.ts';
import type { EscalationGap } from './types.ts';

const none: unknown = undefined;
const AT = 5_000_000;
const lp: LiftParams = { onWindowEnd: 'lift_and_notify' };
const gap = { kind: 'gap', ms: 300_000 } as const;
const w = (over: Partial<ReturnType<typeof window>> = {}) => ({ ...window(AT - 10, AT + 10), ...over });
const label = incident({ maintenance: true, lastNotifiedAt: null, lastStepAt: null });

const lift = (over: Partial<Parameters<typeof decideMaintenanceLift>[0]> = {}) =>
  decideMaintenanceLift({ at: AT, incident: label, stillFailing: true, mute: scope(), escalation: gap, params: lp, ...over });

test('after the window the label is lifted, the incident notifies and escalation is armed: the whole decision', () => {
  const patch = { maintenance: false, lastNotifiedAt: AT, lastStepAt: AT, escalateAt: AT + 300_000, escalationWaits: null };
  assert.deepEqual(lift(), {
    kind: 'changed',
    incidentId: 'inc-1',
    incident: { ...label, ...patch },
    patch,
    expect: {
      status: 'triggered',
      escalationLevel: 0,
      escalateAt: null,
      escalationWaits: null,
      lastStepAt: null,
      maintenance: true,
      groupedInto: null,
      lastNotifiedAt: null,
    },
    events: [
      { type: 'note', at: AT, actorId: null, data: { kind: 'maintenance_lifted' } },
      { type: 'notified', at: AT, actorId: null, data: { reason: 'maintenance_ended' } },
    ],
    timers: [{ kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at: AT + 300_000, index: 1 }],
    notify: true,
    warnings: [],
  });
});

test('without an escalation policy only the notification happens', () => {
  const r = lift({ escalation: { kind: 'none' } });
  assert.deepEqual(r.kind === 'changed' && [r.patch, r.timers], [{ maintenance: false, lastNotifiedAt: AT, lastStepAt: AT }, []]);
});

test('the timer is armed for the step after the last one sent', () => {
  const r = lift({ incident: { ...label, escalationLevel: 2 } });
  assert.deepEqual(r.kind === 'changed' && r.timers.map((t) => t.kind === 'schedule' && t.index), [3]);
});

test('an acknowledged or absorbed incident loses the label but nobody is woken; the absorbed one keeps a waiting timer', () => {
  const acked = lift({ incident: { ...label, status: 'acknowledged', ackedAt: 1 } });
  const got = acked.kind === 'changed' && [acked.patch, acked.events.map((e) => e.type), acked.timers, acked.notify];
  assert.deepEqual(got, [{ maintenance: false }, ['note'], [], false]);
  const absorbed = lift({ incident: { ...label, groupedInto: 'inc-9' } });
  const timer = { kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at: AT + 300_000, index: 1 };
  assert.deepEqual(absorbed.kind === 'changed' && [absorbed.patch, absorbed.timers, absorbed.notify], [
    // I4: no step 0 now (lastStepAt stays null): it goes out when the incident is released.
    { maintenance: false, escalateAt: AT + 300_000, escalationWaits: null },
    [timer],
    false,
  ]);
});

test('F1: a wait of 0 after the lift is legal; an unknown or broken policy lifts anyway and arms the timer for now', () => {
  const armedAt = (escalation: EscalationGap) => {
    const r = lift({ escalation });
    return r.kind === 'changed' ? [r.patch.escalateAt, r.notify] : r.kind;
  };
  assert.deepEqual(armedAt({ kind: 'gap', ms: 0 }), [AT, true]);
  assert.deepEqual(armedAt({ kind: 'unknown' }), [AT, true]);
  assert.deepEqual(armedAt({ kind: 'gap', ms: -1 }), [AT, true]);
  // B1: the broken gap is reported by the lift too; an unknown policy is not a fault of the input.
  const broken = lift({ escalation: { kind: 'gap', ms: NaN } });
  assert.deepEqual(broken.kind === 'changed' && broken.warnings, ['escalation gap']);
  const unknown = lift({ escalation: { kind: 'unknown' } });
  assert.deepEqual(unknown.kind === 'changed' && unknown.warnings, []);
  assert.deepEqual(armedAt({ kind: 'gap', ms: 86_400_001 }), [AT, true]);
  assert.deepEqual(armedAt({ kind: 'gap', ms: 86_400_000 }), [AT + 86_400_000, true]);
});

test('nothing happens inside the window, when the check is healthy again, or by policy', () => {
  const no = (reason: string, i = label) => ({ kind: 'no_change', incident: i, reason });
  assert.deepEqual(lift({ mute: scope([w()]) }), no('still_in_window'));
  assert.equal(lift({ mute: scope([w({ endsAt: AT })]) }).kind, 'changed');
  assert.deepEqual(lift({ stillFailing: false }), no('not_failing'));
  assert.deepEqual(lift({ params: { ...lp, onWindowEnd: 'keep_muted' } }), no('policy_keep_muted'));
  const plain = incident();
  assert.deepEqual(lift({ incident: plain }), no('not_muted', plain));
  const done = incident({ maintenance: true, status: 'resolved' });
  assert.deepEqual(lift({ incident: done }), no('not_muted', done));
});

test('N11: invalid input is a typed error that names the field', () => {
  const bad: [Partial<Parameters<typeof decideMaintenanceLift>[0]>, string][] = [
    [{ at: NaN }, 'at'],
    [{ incident: incident({ escalationLevel: NaN }) }, 'incident'],
    [{ stillFailing: none as boolean }, 'stillFailing'],
    [{ mute: { ...scope(), suppressWhen: none as 'any_service' } }, 'mute.suppressWhen'],
    [{ params: { ...lp, onWindowEnd: none as 'keep_muted' } }, 'params.onWindowEnd'],
  ];
  for (const [over, field] of bad) {
    const error = { code: 'invalid_input', action: 'lift', from: 'triggered', field };
    assert.deepEqual(lift(over), { kind: 'error', error }, field);
  }
});

test('suppression: the end is exclusive, other services and non-suppressing windows do not count', () => {
  assert.equal(isSuppressedByMaintenance([w()], 'svc-1', AT + 10), false);
  assert.equal(isSuppressedByMaintenance([w()], 'svc-1', AT + 9), true);
  assert.equal(isSuppressedByMaintenance([w()], 'svc-1', AT - 10), true);
  assert.equal(isSuppressedByMaintenance([w()], 'svc-1', AT - 11), false);
  assert.equal(isSuppressedByMaintenance([w()], 'svc-2', AT), false);
  assert.equal(isSuppressedByMaintenance([w({ suppressAlerts: false })], 'svc-1', AT), false);
  assert.equal(isSuppressedByMaintenance([w(), w({ suppressAlerts: false })], 'svc-1', AT), true);
});

test('a window with broken bounds silences nobody', () => {
  assert.equal(isSuppressedByMaintenance([w({ suppressAlerts: 'false' as unknown as boolean })], 'svc-1', AT), false);
  for (const over of [{ startsAt: -Infinity }, { endsAt: Infinity }, { startsAt: NaN }, { endsAt: NaN }]) {
    assert.equal(isSuppressedByMaintenance([w(over)], 'svc-1', AT), false);
    assert.equal(mutedUntil(scope([w(over)]), AT), null);
  }
});

test('suppression of a group of services: all or any; an empty group is never suppressed', () => {
  const of = (suppressWhen: MuteScope['suppressWhen'], ...serviceIds: string[]): MuteScope => ({
    windows: [w()],
    serviceIds,
    suppressWhen,
  });
  assert.equal(isSuppressedForServices(of('any_service', 'svc-1', 'svc-2'), AT), true);
  assert.equal(isSuppressedForServices(of('all_services', 'svc-1', 'svc-2'), AT), false);
  assert.equal(isSuppressedForServices(of('all_services', 'svc-1'), AT), true);
  assert.equal(isSuppressedForServices(of('all_services'), AT), false);
});

test('mutedUntil: the first unsuppressed instant, across adjacent, overlapping and unrelated windows', () => {
  assert.equal(mutedUntil(scope(), AT), null);
  assert.equal(mutedUntil(scope([w()]), AT), AT + 10);
  assert.equal(mutedUntil(scope([w()]), AT + 10), null);
  const overlapping = [w(), window(AT + 5, AT + 30), window(AT + 30, AT + 40), window(AT + 41, AT + 50)];
  assert.equal(mutedUntil(scope(overlapping), AT), AT + 40);
  assert.equal(mutedUntil(scope([w(), window(AT - 5, AT + 3, 'svc-9')]), AT), AT + 10);
  const two: MuteScope = {
    windows: [w(), window(AT - 5, AT + 3, 'svc-2')],
    serviceIds: ['svc-1', 'svc-2'],
    suppressWhen: 'all_services',
  };
  assert.equal(mutedUntil(two, AT), AT + 3);
  assert.equal(mutedUntil({ ...two, suppressWhen: 'any_service' }, AT), AT + 10);
  assert.equal(mutedUntil(scope([w()]), NaN), null);
});
