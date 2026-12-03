import assert from 'node:assert/strict';
import { test } from 'node:test';
import { escalate } from './escalation.ts';
import type { EscalateInput, EscalateParams, EscalateResult } from './escalation.ts';
import { escalateInput, escalateParams, incident, scope, Store, txOfEscalation, window, World } from './fixtures.ts';
import type { Incident } from './types.ts';

const none: unknown = undefined;
const DUE = 1_300_000;
const armed = (over: Partial<Incident> = {}) => incident({ escalateAt: DUE, ...over });
const run = (over: Partial<Incident> = {}, input: Partial<EscalateInput> = {}) => escalate(armed(over), escalateInput(input));
const manual = { kind: 'manual', actorId: 'u1' } as const;
const what = (r: EscalateResult): string =>
  r.kind === 'changed' ? 'changed' : r.kind === 'error' ? `error:${r.error.code}` : `${r.kind}:${r.reason}`;
const with_ = (over: Partial<EscalateParams>): Partial<EscalateInput> => ({ params: escalateParams(over) });

const fullExpect = {
  status: 'triggered',
  escalationLevel: 0,
  planBase: 0,
  escalateAt: DUE,
  escalationWaits: null,
  lastStepAt: 1_000_000,
  maintenance: false,
  groupedInto: null,
  lastNotifiedAt: 1_000_000,
};

test('timer: the whole decision - flag, index, notified time, next timer, preconditions', () => {
  const i = armed();
  const patch = {
    escalated: true,
    escalationLevel: 1,
    escalateAt: DUE + 600_000,
    escalationWaits: null,
    lastNotifiedAt: DUE,
    lastStepAt: DUE,
  };
  assert.deepEqual(run(), {
    kind: 'changed',
    incidentId: 'inc-1',
    incident: { ...i, ...patch },
    patch,
    expect: fullExpect,
    events: [
      { type: 'escalated', at: DUE, actorId: null, data: { index: 1, trigger: 'timer' } },
      { type: 'notified', at: DUE, actorId: null, data: { reason: 'escalation', index: 1 } },
    ],
    timers: [
      { kind: 'cancel', incidentId: 'inc-1', name: 'escalate' },
      { kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at: DUE + 600_000, index: 2 },
    ],
    notify: true,
    sends: 'step',
    warnings: [],
  });
});

test('timer: the last step of the plan clears the timer', () => {
  const r = run({}, { step: { index: 1, afterMs: 300_000, gapMs: null } });
  assert.equal(r.kind === 'changed' && r.patch.escalateAt, null);
  assert.deepEqual(r.kind === 'changed' && r.timers, [{ kind: 'cancel', incidentId: 'inc-1', name: 'escalate' }]);
});

test('N10: a gap of 0 is legal, the next step is due at once', () => {
  const r = run({}, { step: { index: 1, afterMs: 300_000, gapMs: 0 } });
  assert.equal(r.kind === 'changed' && r.patch.escalateAt, DUE);
  const next = r.kind === 'changed' ? escalate(r.incident, escalateInput({ step: { index: 2, afterMs: 0, gapMs: 600_000 } })) : r;
  assert.equal(what(next), 'changed');
});

test('N10: the index is global and 0-based - a second cycle is not mistaken for a redelivery', () => {
  // Two levels repeated once: oncall's PlanStep (index, cycle, level) = (0,0,1) (1,0,2) (2,1,1) (3,1,2). Index 0 is the opening.
  const world = new World({ checks: [], gapsMs: [300_000, 600_000, 300_000] });
  world.store.put(armed());
  const seen: unknown[] = [];
  for (const at of [1_300_000, 1_900_000, 2_200_000, 9_000_000]) {
    world.fireTimers(at);
    const i = world.store.get('inc-1');
    seen.push([i.escalationLevel, i.escalateAt]);
  }
  assert.deepEqual(seen, [[1, 1_900_000], [2, 2_200_000], [3, null], [3, null]]); // prettier-ignore
  assert.equal(world.count('escalation'), 3);
  // Passing the 1-based level of the second cycle instead of the index loses the step: it looks like an old one.
  const level1 = escalate(armed({ escalationLevel: 1 }), escalateInput({ step: { index: 1, afterMs: 300_000, gapMs: null } }));
  assert.equal(what(level1), 'no_change:already_applied');
});

test('timer redelivery: the step is already taken', () => {
  const i = armed({ escalationLevel: 1, escalateAt: DUE + 600_000 });
  assert.deepEqual(escalate(i, escalateInput()), { kind: 'no_change', incident: i, reason: 'already_applied', warnings: [] });
});

test('a skipped index is a typed error', () => {
  const r = run({}, { step: { index: 2, afterMs: 0, gapMs: null } });
  const error = { code: 'index_mismatch', action: 'escalate', from: 'triggered', field: 'step.index' };
  assert.deepEqual(r, { kind: 'error', error });
});

test('N3: a timer that is 1 ms early is re-armed at its instant, exactly due it escalates', () => {
  const i = armed();
  assert.deepEqual(run({}, { at: DUE - 1 }), {
    kind: 'rearm',
    reason: 'not_due',
    rearmAt: DUE,
    incidentId: 'inc-1',
    incident: i,
    patch: { escalateAt: DUE },
    expect: fullExpect,
    events: [],
    timers: [
      { kind: 'cancel', incidentId: 'inc-1', name: 'escalate' },
      { kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at: DUE, index: 1 },
    ],
    warnings: [],
  });
  assert.equal(what(run({}, { at: DUE })), 'changed');
  assert.equal(what(run({}, { at: DUE + 3_600_000 })), 'changed');
});

const rearmed = (r: EscalateResult) =>
  r.kind === 'rearm' && [r.reason, r.rearmAt, r.patch.escalateAt, r.incident.escalateAt, r.timers[1], r.incident.escalationLevel];
const schedule = (at: number) => ({ kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at, index: 1 });
const pair = (r: EscalateResult) => (r.kind === 'rearm' ? [r.reason, r.rearmAt] : what(r));

test('N3: a window mutes an incident opened before it, and the timer moves to the end of the window', () => {
  const mute = scope([window(DUE - 10, DUE + 500)]);
  assert.deepEqual(rearmed(run({}, { mute })), ['window', DUE + 500, DUE + 500, DUE + 500, schedule(DUE + 500), 0]);
  // Adjacent windows are followed to the end of the last one.
  const chain = scope([window(DUE + 500, DUE + 900), window(DUE - 10, DUE + 500)]);
  assert.deepEqual(rearmed(run({}, { mute: chain }))?.valueOf(), [
    'window',
    DUE + 900,
    DUE + 900,
    DUE + 900,
    schedule(DUE + 900),
    0,
  ]);
  assert.equal(what(run({}, { mute, ...with_({ muteExistingDuringWindow: false }) })), 'changed');
  assert.equal(what(run({}, { mute: scope([window(DUE - 10, DUE)]) })), 'changed');
  assert.equal(what(run({}, { mute: scope([window(DUE - 10, DUE + 10, 'svc-9')]) })), 'changed');
});

test('N3: a muted timer is not lost - it escalates as soon as the window is over', () => {
  const world = new World({ checks: [], gapsMs: [300_000], windows: [window(DUE - 10, DUE + 500)] });
  world.store.put(armed());
  world.fireTimers(DUE);
  assert.deepEqual([world.store.get('inc-1').escalateAt, world.count('escalation')], [DUE + 500, 0]);
  world.fireTimers(DUE + 499);
  assert.equal(world.count('escalation'), 0);
  world.fireTimers(DUE + 500);
  assert.deepEqual([world.store.get('inc-1').escalationLevel, world.count('escalation')], [1, 1]);
  assert.deepEqual(world.store.problems(), []);
});

test('N3: a labelled incident waits for the window, then for the lift, or stops by policy', () => {
  const label = { maintenance: true };
  const mute = scope([window(DUE - 10, DUE + 500)]);
  assert.deepEqual(rearmed(run(label, { mute })), ['label', DUE + 500, DUE + 500, DUE + 500, schedule(DUE + 500), 0]);
  assert.deepEqual(rearmed(run(label)), ['label', DUE + 30_000, DUE + 30_000, DUE + 30_000, schedule(DUE + 30_000), 0]);
  // The label mutes whatever the parameter for incidents opened before a window says.
  assert.equal(what(run(label, { mute, ...with_({ muteExistingDuringWindow: false }) })), 'rearm:label');
  const i = armed(label);
  assert.deepEqual(run(label, with_({ onWindowEnd: 'keep_muted' })), {
    kind: 'stop',
    reason: 'label_kept',
    incidentId: 'inc-1',
    incident: { ...i, escalateAt: null },
    patch: { escalateAt: null, escalationWaits: null },
    expect: { ...fullExpect, maintenance: true },
    events: [],
    timers: [{ kind: 'cancel', incidentId: 'inc-1', name: 'escalate' }],
    warnings: [],
  });
  assert.equal(what(run(label, { mute, ...with_({ onWindowEnd: 'keep_muted' }) })), 'rearm:label');
});

test('N3: a deleted check or no_data defers the timer by parameter, and never drops it', () => {
  const at = DUE + 30_000;
  const want = (reason: string) => [reason, at, at, at, schedule(at), 0];
  assert.deepEqual(rearmed(run({}, { checkDeleted: true, ...with_({ whileDeletedCheck: 'mute' }) })), want('deleted_check'));
  assert.deepEqual(rearmed(run({}, { checkNoData: true, ...with_({ whileNoData: 'mute' }) })), want('no_data'));
  assert.equal(what(run({}, { checkDeleted: true })), 'changed');
  assert.equal(what(run({}, { checkNoData: true })), 'changed');
  assert.equal(what(run({}, with_({ whileDeletedCheck: 'mute', whileNoData: 'mute' }))), 'changed');
});

test('timer: an ended plan stops the timer; a missing timer, an ack, a resolve and an absorbing root are final', () => {
  assert.equal(what(run({}, { step: null })), 'stop:exhausted');
  assert.equal(what(run({}, { step: null, at: DUE - 1 })), 'rearm:not_due');
  assert.equal(what(run({ escalateAt: null })), 'no_change:not_scheduled');
  assert.equal(what(run({ escalateAt: null }, { step: null })), 'no_change:not_scheduled');
  assert.equal(what(run({ status: 'resolved' })), 'no_change:resolved');
});

const root9 = (over: Partial<Incident> = {}) =>
  incident({ id: 'inc-9', rootCheckId: 'chk-9', rootServiceId: 'svc-9', escalateAt: DUE + 50_000, ...over });

test('F3: an absorbed incident waits while its root carries the alarm, and speaks when it does not', () => {
  const absorbed = { groupedInto: 'inc-9' };
  // Carried: the timer waits one recheck, the chain is neither restarted nor lost.
  assert.deepEqual(rearmed(run(absorbed, { root: root9() })), [
    'grouped',
    DUE + 30_000,
    DUE + 30_000,
    DUE + 30_000,
    schedule(DUE + 30_000),
    0,
  ]);
  // Not carried - closed, acknowledged, not escalating, a warning, labelled, itself absorbed, or not loaded: the step is
  // taken and the incident released in the same update.
  for (const root of [
    null,
    root9({ status: 'resolved' }),
    root9({ status: 'acknowledged', escalateAt: null }),
    root9({ escalateAt: null }),
    root9({ severity: 'warning' }),
    root9({ maintenance: true }),
    root9({ groupedInto: 'inc-x' }),
    root9({ id: 'inc-other' }),
  ]) {
    const r = run(absorbed, { root });
    assert.equal(r.kind, 'changed', JSON.stringify(root));
    if (r.kind !== 'changed') continue;
    assert.deepEqual(
      [r.patch.groupedInto, r.events[0], r.expect.groupedInto],
      [null, { type: 'note', at: DUE, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-9' } }, 'inc-9'],
    );
  }
  // Not due yet: it waits for its own instant first.
  assert.equal(what(run(absorbed, { root: null, at: DUE - 1 })), 'rearm:not_due');
});

test('F4: a window re-arm never sleeps past the next look, so a shortened or deleted window is noticed', () => {
  const week = scope([window(DUE - 10, DUE + 7 * 86_400_000)]);
  assert.deepEqual(rearmed(run({}, { mute: week })), [
    'window',
    DUE + 30_000,
    DUE + 30_000,
    DUE + 30_000,
    schedule(DUE + 30_000),
    0,
  ]);
  assert.deepEqual(pair(run({ maintenance: true }, { mute: week })), ['label', DUE + 30_000]);
  // The window was deleted after an hour: the next look escalates.
  assert.equal(what(run({ escalateAt: DUE + 30_000 }, { at: DUE + 30_000 })), 'changed');
  // A short window still ends where it ends.
  assert.deepEqual(pair(run({}, { mute: scope([window(DUE - 10, DUE + 500)]) })), ['window', DUE + 500]);
});

test('F5: an escalate_at further away than any wait can be is broken and is due now', () => {
  const far = DUE + 86_400_000 + 10 * 60_000;
  assert.equal(what(run({ escalateAt: far + 1 })), 'changed');
  assert.deepEqual(pair(run({ escalateAt: far })), ['not_due', far]);
});

test('B1: a timer armed for "now" (policy unknown at the opening) waits the real wait after step 0 before step 1', () => {
  // Opened at 1_000_000 with an unknown policy: the timer is armed for 1_000_000. The policy loads, step 1 waits 300_000.
  const early = armed({ escalateAt: 1_000_000 });
  assert.deepEqual(pair(escalate(early, escalateInput({ at: 1_000_010 }))), ['not_due', 1_300_000]);
  assert.equal(what(escalate(early, escalateInput({ at: 1_300_000 }))), 'changed');
  // The same after a step: step 2 waits its gap after the real send of step 1.
  const after = armed({ escalationLevel: 1, lastStepAt: 2_000_000, escalateAt: 2_000_000 });
  const step2 = { index: 2, afterMs: 600_000, gapMs: null };
  assert.deepEqual(pair(escalate(after, escalateInput({ at: 2_000_001, step: step2 }))), ['not_due', 2_600_000]);
  assert.equal(what(escalate(after, escalateInput({ at: 2_600_000, step: step2 }))), 'changed');
  // A last step further ahead than clocks disagree is broken and not trusted: the timer instant rules.
  const future = armed({ lastStepAt: DUE + 10 * 60_000 + 1 });
  assert.equal(what(escalate(future, escalateInput())), 'changed');
});

test('B1 (minor): a worker whose clock is behind within the skew does not fire a legitimate one-day wait early', () => {
  // The step was sent at 5_000_000 (another worker's clock), its timer is a day later; this worker is 10 min behind.
  const day = armed({ lastStepAt: 5_000_000, escalateAt: 5_000_000 + 86_400_000 });
  assert.deepEqual(pair(escalate(day, escalateInput({ at: 5_000_000 - 600_000 }))), ['not_due', 5_000_000 + 86_400_000]);
  // Far beyond any wait after the last step: broken, replaced by the real due time of the step.
  const broken = armed({ lastStepAt: 5_000_000, escalateAt: 5_000_000 + 86_400_000 + 10 * 60_000 + 1 });
  assert.deepEqual(pair(escalate(broken, escalateInput({ at: 5_000_000 }))), ['not_due', 5_300_000]);
  assert.equal(what(escalate({ ...broken, escalateAt: 5_300_000 }, escalateInput({ at: 5_300_000 }))), 'changed');
});

test('B3: a re-arm with a mute records why the timer waits; paging, stopping and lifting clear it', () => {
  const waits = (r: EscalateResult) =>
    r.kind === 'rearm' || r.kind === 'stop' || r.kind === 'changed' ? r.patch.escalationWaits : what(r);
  assert.equal(waits(run({}, { mute: scope([window(DUE - 10, DUE + 500)]) })), 'window');
  assert.equal(waits(run({ maintenance: true })), 'label');
  assert.equal(waits(run({}, { checkDeleted: true, ...with_({ whileDeletedCheck: 'mute' }) })), 'deleted_check');
  assert.equal(waits(run({}, { checkNoData: true, ...with_({ whileNoData: 'mute' }) })), 'no_data');
  assert.equal(waits(run({ groupedInto: 'inc-9' }, { root: root9() })), 'grouped');
  // Not due is no mute: what was recorded stays.
  assert.equal(waits(run({ escalationWaits: 'window' }, { at: DUE - 1 })), undefined);
  assert.equal(waits(run({ escalationWaits: 'window' })), null);
  assert.equal(waits(run({ escalationWaits: 'window' }, { step: null })), null);
});

test("B3: a root whose timer only waits carries nobody's alarm - for every mute", () => {
  for (const escalationWaits of ['window', 'deleted_check', 'no_data', 'label', 'grouped'] as const) {
    const r = run({ groupedInto: 'inc-9' }, { root: root9({ escalationWaits }) });
    assert.equal(what(r), 'changed', escalationWaits);
    assert.equal(r.kind === 'changed' && r.patch.groupedInto, null, escalationWaits);
  }
});

test('I4: an incident lifted while absorbed sends its step 0 when it is released, then the plan from step 1', () => {
  const never = { groupedInto: 'inc-9', lastNotifiedAt: null, lastStepAt: null };
  const r = run(never, { root: null });
  assert.deepEqual(r.kind === 'changed' && [r.patch, r.events, r.notify, r.incident.escalationLevel], [
    { escalateAt: DUE + 300_000, escalationWaits: null, lastNotifiedAt: DUE, lastStepAt: DUE, groupedInto: null },
    [
      { type: 'note', at: DUE, actorId: null, data: { kind: 'released', rootIncidentId: 'inc-9' } },
      { type: 'notified', at: DUE, actorId: null, data: { reason: 'first_notice' } },
    ],
    true,
    0,
  ]);
  assert.deepEqual(r.kind === 'changed' && r.timers[1], schedule(DUE + 300_000));
  // Still absorbed: it waits like any absorbed incident.
  assert.equal(what(run(never, { root: root9() })), 'rearm:grouped');
  // Only "never told" means step 0 is owed: a row with a notification or a sent step takes step 1.
  for (const over of [{ lastNotifiedAt: 5 }, { lastStepAt: 5 }]) {
    const s = run({ ...never, ...over }, { root: null });
    assert.equal(s.kind === 'changed' && s.incident.escalationLevel, 1, JSON.stringify(over));
  }
  // Not absorbed and never told (no lift): its step 0 goes out too, without a release note.
  const plain = run({ lastNotifiedAt: null, lastStepAt: null });
  assert.deepEqual(plain.kind === 'changed' && plain.events.map((e) => e.data), [{ reason: 'first_notice' }]);
});

test('T-095/2: a last step ahead of the clock is trusted within the skew like every other instant; one ms more is broken', () => {
  const ahead = (lastStepAt: number) => escalate(armed({ lastStepAt, escalateAt: DUE }), escalateInput());
  assert.deepEqual(pair(ahead(DUE + 600_000)), ['not_due', DUE + 600_000 + 300_000]);
  assert.equal(what(ahead(DUE + 600_001)), 'changed');
  // A day ahead (main trusted it, holding the step back for a day) is broken.
  assert.equal(what(ahead(DUE + 86_400_000)), 'changed');
});

test('T-095 B-1: a "changed" result says what it sends - step 0 is never the targets of the step passed in', () => {
  const never = { groupedInto: 'inc-9', lastNotifiedAt: null, lastStepAt: null };
  const sends = (r: EscalateResult) => (r.kind === 'changed' ? [r.sends, r.incident.escalationLevel] : what(r));
  // Index 1 is passed (for its wait), step 0 is sent; the level stays 0.
  assert.deepEqual(sends(run(never, { root: null })), ['first_notice', 0]);
  // A one-step plan: no step at all is passed, step 0 is sent.
  assert.deepEqual(sends(run(never, { root: null, step: null })), ['first_notice', 0]);
  // A told incident: the step passed in is sent.
  assert.deepEqual(sends(run({}, {})), ['step', 1]);
  assert.deepEqual(sends(run({}, { trigger: manual })), ['step', 1]);
  assert.deepEqual(sends(run({ groupedInto: 'inc-9' }, { root: null })), ['step', 1]);
});

test('T-095/3: a one-step plan (no step 1) still sends step 0 of an incident lifted while absorbed, then stops', () => {
  const never = { groupedInto: 'inc-9', lastNotifiedAt: null, lastStepAt: null };
  const r = run(never, { root: null, step: null });
  assert.deepEqual(r.kind === 'changed' && [r.patch, r.events.map((e) => e.data), r.timers], [
    { escalateAt: null, escalationWaits: null, lastNotifiedAt: DUE, lastStepAt: DUE, groupedInto: null },
    [{ kind: 'released', rootIncidentId: 'inc-9' }, { reason: 'first_notice' }],
    [{ kind: 'cancel', incidentId: 'inc-1', name: 'escalate' }],
  ]);
  // Armed for now by an unknown policy at the lift: not held back by a wait it does not have.
  assert.equal(what(run({ ...never, escalateAt: DUE - 1 }, { root: null, step: null })), 'changed');
  // Still absorbed, it waits; once told, an ended plan stops as before.
  assert.equal(what(run(never, { root: root9(), step: null })), 'rearm:grouped');
  assert.equal(what(run({}, { step: null })), 'stop:exhausted');
});

test("T-095/4: a root row that cannot be read carries nobody's alarm and is reported, instead of blocking the timer", () => {
  for (const broken of [
    { escalationWaits: 'newer_reason' as 'window' },
    { escalationLevel: NaN },
    { status: undefined as unknown as 'triggered' },
  ]) {
    const r = run({ groupedInto: 'inc-9' }, { root: root9(broken) });
    assert.equal(what(r), 'changed', JSON.stringify(broken));
    assert.equal(r.kind === 'changed' && r.patch.groupedInto, null);
    assert.equal(r.kind !== 'error' && r.warnings.length, 1);
    assert.match(r.kind !== 'error' ? (r.warnings[0] ?? '') : '', /^root incident\./);
  }
  // A sound root is no warning.
  const ok = run({ groupedInto: 'inc-9' }, { root: root9() });
  assert.deepEqual(ok.kind !== 'error' && ok.warnings, []);
});

test('T-095/1: every release by the timer clears what the incident recorded as its wait', () => {
  const r = run({ groupedInto: 'inc-9', escalationWaits: 'grouped' }, { root: null });
  assert.equal(r.kind === 'changed' && r.patch.escalationWaits, null);
});

test('N2: the timer never runs on an acknowledged incident, whatever the parameters and the instant', () => {
  for (const manualWhenAcknowledged of ['allow', 'refuse'] as const) {
    for (const escalateAt of [DUE, null]) {
      for (const at of [DUE - 1, DUE, DUE + 1]) {
        const r = run({ status: 'acknowledged', escalateAt }, { at, ...with_({ manualWhenAcknowledged }) });
        assert.equal(what(r), 'no_change:acknowledged');
      }
    }
  }
});

test('N2: manual escalation needs neither a due time nor a timer', () => {
  const early = run({}, { at: DUE - 200_000, trigger: manual });
  const at = DUE - 200_000;
  assert.deepEqual(early.kind === 'changed' && [early.patch, early.timers, early.expect], [
    { escalated: true, escalationLevel: 1, escalateAt: at + 600_000, escalationWaits: null, lastNotifiedAt: at, lastStepAt: at },
    [
      { kind: 'cancel', incidentId: 'inc-1', name: 'escalate' },
      { kind: 'schedule', incidentId: 'inc-1', name: 'escalate', at: at + 600_000, index: 2 },
    ],
    fullExpect,
  ]);
  assert.deepEqual(early.kind === 'changed' && early.events, [
    { type: 'escalated', at, actorId: 'u1', data: { index: 1, trigger: 'manual' } },
    { type: 'notified', at, actorId: null, data: { reason: 'escalation', index: 1 } },
  ]);
  assert.equal(what(run({ escalateAt: null }, { trigger: manual })), 'changed');
  // After the manual step the old timer of the same step finds it taken.
  const store = new Store([armed()]);
  assert.equal(store.commit(txOfEscalation(early, at) ?? {}), true);
  assert.equal(what(escalate(store.get('inc-1'), escalateInput())), 'no_change:already_applied');
  // A second click sends nothing.
  assert.equal(what(escalate(store.get('inc-1'), escalateInput({ at, trigger: manual }))), 'no_change:already_applied');
});

test('N2/Q-40: a manual escalation of an acknowledged incident is a parameter and never re-arms a timer', () => {
  const acked = { status: 'acknowledged', escalateAt: null } as const;
  assert.equal(what(run(acked, { trigger: manual })), 'no_change:acknowledged');
  const r = run(acked, { trigger: manual, ...with_({ manualWhenAcknowledged: 'allow' }) });
  assert.deepEqual(r.kind === 'changed' && [r.incident.status, r.incident.escalationLevel, r.patch.escalateAt, r.timers], [
    'acknowledged',
    1,
    null,
    [{ kind: 'cancel', incidentId: 'inc-1', name: 'escalate' }],
  ]);
});

test('manual while muted is a parameter; an absorbed or labelled incident gets no timer from it', () => {
  const mute = scope([window(DUE - 10, DUE + 500)]);
  const allow = with_({ manualWhileMuted: 'allow' });
  assert.equal(what(run({ maintenance: true }, { trigger: manual })), 'no_change:muted');
  assert.equal(what(run({}, { trigger: manual, mute })), 'no_change:muted');
  assert.equal(what(run({}, { trigger: manual, mute, ...with_({ muteExistingDuringWindow: false }) })), 'changed');
  const armsAt = (r: EscalateResult) => (r.kind === 'changed' ? r.patch.escalateAt : what(r));
  assert.equal(armsAt(run({}, { trigger: manual, mute, ...allow })), DUE + 600_000);
  assert.equal(armsAt(run({ maintenance: true, escalateAt: null }, { trigger: manual, ...allow })), null);
  // An absorbed incident keeps its timer, which only waits while the root carries the alarm.
  assert.equal(armsAt(run({ groupedInto: 'inc-9', escalateAt: null }, { trigger: manual })), DUE + 600_000);
  // Neither a deleted check nor missing data stops a person.
  const quiet = with_({ whileDeletedCheck: 'mute', whileNoData: 'mute' });
  assert.equal(what(run({}, { trigger: manual, checkDeleted: true, checkNoData: true, ...quiet })), 'changed');
});

test('manual: an ended plan and a resolved incident', () => {
  assert.equal(what(run({}, { trigger: manual, step: null })), 'no_change:exhausted');
  const r = run({ status: 'resolved', escalateAt: null }, { trigger: manual });
  const error = { code: 'illegal_transition', action: 'escalate', from: 'resolved', field: null };
  assert.deepEqual(r, { kind: 'error', error });
});

test('N11: every number and enum is validated, a missing one is a typed error that names the field', () => {
  const p = (over: Partial<Record<keyof EscalateParams, unknown>>) => ({
    params: { ...escalateParams(), ...over } as EscalateParams,
  });
  const bad: [Partial<EscalateInput>, string][] = [
    [{ at: NaN }, 'at'],
    [{ at: none as number }, 'at'],
    [{ trigger: { kind: 'cron' as 'timer' } }, 'trigger.kind'],
    [{ trigger: { kind: 'manual', actorId: '' } }, 'trigger.actorId'],
    [{ step: none as null }, 'step.index'],
    [{ step: { index: 0, afterMs: 1, gapMs: 1 } }, 'step.index'],
    [{ step: { index: NaN, afterMs: 1, gapMs: 1 } }, 'step.index'],
    [{ step: { index: 1, afterMs: -1, gapMs: 1 } }, 'step.afterMs'],
    [{ step: { index: 1, afterMs: NaN, gapMs: 1 } }, 'step.afterMs'],
    [{ step: { index: 1, afterMs: none as number, gapMs: 1 } }, 'step.afterMs'],
    [{ step: { index: 1, afterMs: 300_000, gapMs: -1 } }, 'step.gapMs'],
    [{ step: { index: 1, afterMs: 300_000, gapMs: NaN } }, 'step.gapMs'],
    [{ step: { index: 1, afterMs: 300_000, gapMs: Infinity } }, 'step.gapMs'],
    [{ step: { index: 1, afterMs: 300_000, gapMs: none as null } }, 'step.gapMs'],
    [{ mute: { ...scope(), suppressWhen: none as 'any_service' } }, 'mute.suppressWhen'],
    [{ checkDeleted: none as boolean }, 'checkDeleted'],
    [{ checkNoData: none as boolean }, 'checkNoData'],
    [p({ muteExistingDuringWindow: none }), 'params.muteExistingDuringWindow'],
    [p({ onWindowEnd: none }), 'params.onWindowEnd'],
    [p({ whileDeletedCheck: none }), 'params.whileDeletedCheck'],
    [p({ whileNoData: 'x' }), 'params.whileNoData'],
    [p({ recheckMs: 0 }), 'params.recheckMs'],
    [p({ recheckMs: NaN }), 'params.recheckMs'],
    [p({ recheckMs: 86_400_001 }), 'params.recheckMs'],
    [p({ manualWhenAcknowledged: none }), 'params.manualWhenAcknowledged'],
    [p({ manualWhileMuted: none }), 'params.manualWhileMuted'],
  ];
  for (const [over, field] of bad) {
    const error = { code: 'invalid_input', action: 'escalate', from: 'triggered', field };
    assert.deepEqual(run({}, over), { kind: 'error', error }, field);
  }
  const broken = run({ escalationLevel: NaN });
  assert.equal(broken.kind === 'error' && broken.error.field, 'incident.escalationLevel');
});

test('Q-40: a manual escalation of an acknowledged incident needs no due time (before it, no timer)', () => {
  const allow = with_({ manualWhenAcknowledged: 'allow' });
  const r = run({ status: 'acknowledged', escalateAt: null }, { at: DUE - 250_000, trigger: manual, ...allow });
  assert.equal(what(r), 'changed');
  assert.equal(r.kind === 'changed' && r.patch.escalateAt, null);
});

test('T-116: a manual restart of a finished plan writes planBase and guards it with the expectation', () => {
  const step = { index: 1, afterMs: 0, gapMs: 600_000 };
  const r = run({ planBase: 0, escalateAt: null }, { trigger: manual, step, restart: true });
  assert.equal(what(r), 'changed');
  if (r.kind !== 'changed') return;
  assert.equal(r.patch.planBase, 1);
  assert.equal(r.patch.escalationLevel, 1);
  assert.equal(r.expect.planBase, 0);
  assert.deepEqual(r.events[0], { type: 'escalated', at: 1_300_000, actorId: 'u1', data: { index: 1, trigger: 'manual', restart: true } });
  // Without restart planBase is untouched; a restart over an ended restarted plan is still an exhausted no_change.
  assert.equal(what(run({}, { trigger: manual, step, restart: true })), 'no_change:not_finished', 'a timer is running');
  assert.equal(what(run({ escalateAt: null }, { trigger: manual, step: { ...step, afterMs: 5 }, restart: true })), 'no_change:not_finished');
  const plain = run({}, { trigger: manual });
  assert.equal(plain.kind === 'changed' && 'planBase' in plain.patch, false);
  assert.equal(what(run({ escalateAt: null }, { trigger: manual, step: null, restart: true })), 'no_change:exhausted');
});

test('T-116: restart is for a person only, and planBase is a validated column', () => {
  const step = { index: 1, afterMs: 0, gapMs: null };
  assert.deepEqual(what(run({}, { step, restart: true })), 'error:invalid_input');
  assert.deepEqual(what(run({}, { trigger: manual, restart: 1 as never })), 'error:invalid_input');
  for (const planBase of [-1, 1.5, Number.NaN, undefined as never]) assert.equal(what(run({ planBase }, { trigger: manual })), 'error:invalid_input');
});

test('T-116: the world restarts a finished plan by hand and lets the timer follow the new plan', () => {
  const w = new World({ checks: [], gapsMs: [600_000] });
  w.store.put(armed());
  w.escalate('inc-1', 2_000_000, manual);
  assert.equal(w.store.get('inc-1').escalationLevel, 1);
  assert.equal(what(w.escalate('inc-1', 2_100_000, manual)), 'changed');
  const i = w.store.get('inc-1');
  assert.deepEqual([i.escalationLevel, i.planBase], [2, 2]);
  w.escalate('inc-1', 2_100_000 + 600_000);
  const j = w.store.get('inc-1');
  assert.deepEqual([j.escalationLevel, j.planBase], [3, 2]);
});
