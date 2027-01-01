import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as oncall from './index.ts';
import { zoneOffsetMs, zoneView } from './time.ts';
import type { ZoneCache } from './time.ts';
import { DAY, HOUR, LIMITS, MAX_INSTANT, MAX_OFFSET_DAYS, MAX_RANGE_MS, MINUTE, OnCallError } from './index.ts';
import type { EscalationState, Layer, Override, Policy, ResolveContext, Schedule, ScheduleRules, StepOptions, SwapRequest, Vacation } from './index.ts';

// Every exported function against malformed numbers. Work is counted in steps (zone lookups and arithmetic calls), not in
// time: a call that goes over the budget is stopped by the counter itself, so a hang is a failure and not a stuck test.

const BAD = [Number.NaN, Infinity, -Infinity, 1e300, -1e300, 2 ** 53, -(2 ** 53), 0.5, -0.5, 1e15];
const BUDGET = 3000;

class StepLimit extends Error {}

function counted<T>(budget: number, run: () => T): { value: T; steps: number } {
  const proto = Intl.DateTimeFormat.prototype;
  const { floor, max, min } = Math;
  const { UTC } = Date;
  const parts = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let steps = 0;
  const tick = (): void => {
    steps++;
    if (steps > budget) throw new StepLimit(`more than ${budget} steps`);
  };
  Math.floor = (x) => (tick(), floor(x));
  Math.max = (...x) => (tick(), max(...x));
  Math.min = (...x) => (tick(), min(...x));
  Date.UTC = (...x) => (tick(), UTC(...x));
  proto.formatToParts = function (this: Intl.DateTimeFormat, ...args: Parameters<Intl.DateTimeFormat['formatToParts']>) {
    tick();
    return parts.apply(this, args);
  };
  try {
    const value = run();
    return { value, steps };
  } finally {
    Object.assign(Math, { floor, max, min });
    Date.UTC = UTC;
    proto.formatToParts = parts;
  }
}

/** Returns or throws the typed error, within the budget. */
function survives(name: string, run: () => unknown): void {
  try {
    counted(BUDGET, run);
  } catch (e) {
    assert.ok(e instanceof OnCallError, `${name}: ${String(e)}`);
  }
}

const T = Date.UTC(2026, 2, 10);
const rules: ScheduleRules = { samePersonBothLayers: 'forbid' };
const primary: Layer = { kind: 'primary', rotationDays: 7, members: ['a', 'b', 'c'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] };
const reserve: Layer = { kind: 'secondary', rotationDays: 7, members: ['x', 'y'], offsetDays: 3 };
const override: Override = { id: 'o', kind: 'manual', createdAt: 1, userId: 'z', startsAt: T, endsAt: T + DAY };
const vacation: Vacation = { userId: 'b', startsAt: T - DAY, endsAt: T + DAY };
const good: Schedule = {
  id: 's1',
  timezone: 'Europe/Berlin',
  handoffDow: 1,
  handoffTime: '09:00',
  anchorDate: '2026-03-02',
  rules,
  layers: [primary, reserve],
  overrides: [override],
  vacations: [vacation],
};
const policy: Policy = {
  id: 'p',
  version: 1,
  repeatTimes: 1,
  levels: [
    { delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] },
    { delayMin: 0, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }] },
  ],
};
const ctx: ResolveContext = { schedules: { s1: good }, severity: 'warning', onNobody: 'notify_members' };
const options: StepOptions = { repeatPauseMin: 20, onPolicyChange: 'restart' };
const state: EscalationState = { ...oncall.startEscalation(policy, T), sentCount: 1, lastSentAt: T, snoozedUntil: { u: T + HOUR } };
const swapStart = Date.UTC(2026, 2, 16, 8);
const swap: SwapRequest = { id: 'r', scheduleId: 's1', fromUserId: 'c', toUserId: 'a', startsAt: swapStart, endsAt: swapStart + DAY, createdAt: T, status: 'pending' };
const known = { userIds: new Set(['a', 'b', 'c', 'x', 'y', 'z']), schedules: new Map([['s1', new Set(['primary', 'secondary'] as const)]]), channelIds: new Set<string>() };

/** Every numeric field of a schedule, one at a time. */
const schedules: Record<string, (v: number) => Schedule> = {
  handoffDow: (v) => ({ ...good, handoffDow: v }),
  rotationDays: (v) => ({ ...good, layers: [{ ...primary, rotationDays: v }, { ...reserve, rotationDays: v }] }),
  offsetDays: (v) => ({ ...good, layers: [{ ...primary, offsetDays: v }, { ...reserve, offsetDays: v }] }),
  'override.createdAt': (v) => ({ ...good, overrides: [{ ...override, id: 'o2', createdAt: v }, override] }),
  'override.startsAt': (v) => ({ ...good, overrides: [{ ...override, startsAt: v }] }),
  'override.endsAt': (v) => ({ ...good, overrides: [{ ...override, endsAt: v }] }),
  'vacation.startsAt': (v) => ({ ...good, vacations: [{ ...vacation, startsAt: v }] }),
  'vacation.endsAt': (v) => ({ ...good, vacations: [{ ...vacation, endsAt: v }] }),
};

const policies: Record<string, (v: number) => Policy> = {
  version: (v) => ({ ...policy, version: v }),
  repeatTimes: (v) => ({ ...policy, repeatTimes: v }),
  'levels[0].delayMin': (v) => ({ ...policy, levels: policy.levels.map((l, i) => (i === 0 ? { ...l, delayMin: v } : l)) }),
  'levels[1].delayMin': (v) => ({ ...policy, levels: policy.levels.map((l, i) => (i === 1 ? { ...l, delayMin: v } : l)) }),
};

const states: Record<string, (v: number) => EscalationState> = {
  startedAt: (v) => ({ ...state, startedAt: v, sentCount: 0, lastSentAt: null }),
  sentCount: (v) => ({ ...state, sentCount: v }),
  planBase: (v) => ({ ...state, planBase: v }),
  lastSentAt: (v) => ({ ...state, lastSentAt: v }),
  policyVersion: (v) => ({ ...state, policyVersion: v }),
  snoozedUntil: (v) => ({ ...state, snoozedUntil: { u: v } }),
};

const swaps: Record<string, (v: number) => SwapRequest> = {
  startsAt: (v) => ({ ...swap, startsAt: v }),
  endsAt: (v) => ({ ...swap, endsAt: v }),
  createdAt: (v) => ({ ...swap, createdAt: v }),
};

const onSchedules = (f: (s: Schedule) => unknown): ((v: number) => unknown)[] => Object.values(schedules).map((make) => (v) => f(make(v)));
const onPolicies = (f: (p: Policy) => unknown): ((v: number) => unknown)[] => Object.values(policies).map((make) => (v) => f(make(v)));
const onStates = (f: (s: EscalationState) => unknown): ((v: number) => unknown)[] => Object.values(states).map((make) => (v) => f(make(v)));
const onSwaps = (f: (r: SwapRequest) => unknown): ((v: number) => unknown)[] => Object.values(swaps).map((make) => (v) => f(make(v)));
const onContext = (f: (c: ResolveContext) => unknown): ((v: number) => unknown)[] => onSchedules((s) => f({ ...ctx, schedules: { s1: s } }));
const onRange = (f: (from: number, to: number) => unknown): ((v: number) => unknown)[] => [(v) => f(v, T), (v) => f(T, v), (v) => f(v, v), (v) => f(v, v + DAY)];

const step = oncall.nextStep(policy, oncall.startEscalation(policy, T), T, options);
assert.equal(step.kind, 'send');
const patch = step.kind === 'send' ? step.patch : null;
assert.ok(patch);

/** One entry per exported function: the calls that receive the malformed number. A new export without an entry fails the test below. */
const calls: Record<string, ((v: number) => unknown)[]> = {
  OnCallError: [],
  ignoredEntries: onSchedules((s) => oncall.ignoredEntries(s)),
  scheduleConfigProblems: onSchedules((s) => oncall.scheduleConfigProblems(s)),
  layerTimeline: [...onSchedules((s) => oncall.layerTimeline(s, 'primary', T, T + 30 * DAY)), ...onRange((a, b) => oncall.layerTimeline(good, 'primary', a, b))],
  overrideTimeline: [...onSchedules((s) => oncall.overrideTimeline(s, T, T + 30 * DAY)), ...onRange((a, b) => oncall.overrideTimeline(good, a, b))],
  effectiveTimeline: [...onSchedules((s) => oncall.effectiveTimeline(s, 'secondary', T, T + 30 * DAY)), ...onRange((a, b) => oncall.effectiveTimeline(good, 'secondary', a, b))],
  finalTimeline: [...onSchedules((s) => oncall.finalTimeline(s, T, T + 30 * DAY)), ...onRange((a, b) => oncall.finalTimeline(good, a, b))],
  sameInBothLayers: [...onSchedules((s) => oncall.sameInBothLayers(s, T, T + 30 * DAY)), ...onRange((a, b) => oncall.sameInBothLayers(good, a, b))],
  timeline: [...onSchedules((s) => oncall.timeline(s, T, T + 30 * DAY)), ...onRange((a, b) => oncall.timeline(good, a, b))],
  criticalOnlyIntervals: [...onSchedules((s) => oncall.criticalOnlyIntervals(s, 'primary', T, T + 30 * DAY)), ...onRange((a, b) => oncall.criticalOnlyIntervals(good, 'primary', a, b))],
  onCallAt: [...onSchedules((s) => oncall.onCallAt(s, T)), ...onSchedules((s) => oncall.onCallAt(s, T, 'secondary')), (v) => oncall.onCallAt(good, v)],
  onCallLookup: [
    ...onSchedules((s) => oncall.onCallLookup(s, T, T + DAY)(T, 'secondary')),
    ...onRange((a, b) => oncall.onCallLookup(good, a, b)(T)),
    (v) => oncall.onCallLookup(good, 0, MAX_RANGE_MS)(v),
  ],
  pagesAllowed: [],
  nextShift: [...onSchedules((s) => oncall.nextShift(s, 'a', T, 60 * DAY)), (v) => oncall.nextShift(good, 'a', v, DAY), (v) => oncall.nextShift(good, 'a', T, v)],
  remindersDue: [
    ...onSchedules((s) => oncall.remindersDue(s, T, T + DAY)),
    (v) => oncall.remindersDue(good, v, T),
    (v) => oncall.remindersDue(good, T, v),
    (v) => oncall.remindersDue(good, v, v),
    (v) => oncall.remindersDue(good, T, T + DAY, v),
  ],
  reminderForNewShift: [(v) => oncall.reminderForNewShift('a', v, T), (v) => oncall.reminderForNewShift('a', T, v), (v) => oncall.reminderForNewShift('a', T, T - 1, v)],
  calendarEvents: [...onSchedules((s) => oncall.calendarEvents(s, T, T + 30 * DAY)), ...onRange((a, b) => oncall.calendarEvents(good, a, b))],
  createSwapRequest: [
    ...onSchedules((s) => oncall.createSwapRequest(s, swap, [], T)),
    ...onSwaps((r) => oncall.createSwapRequest(good, r, [], T)),
    ...onSwaps((r) => oncall.createSwapRequest(good, swap, [r], T)),
    (v) => oncall.createSwapRequest(good, swap, [], v),
  ],
  acceptSwap: [...onSchedules((s) => oncall.acceptSwap(s, swap, 'a', T)), ...onSwaps((r) => oncall.acceptSwap(good, r, 'a', T)), (v) => oncall.acceptSwap(good, swap, 'a', v)],
  declineSwap: [...onSwaps((r) => oncall.declineSwap(r, 'a', T)), (v) => oncall.declineSwap(swap, 'a', v)],
  cancelSwap: [...onSwaps((r) => oncall.cancelSwap(r, 'c', T)), (v) => oncall.cancelSwap(swap, 'c', v)],
  expireSwapRequests: [...onSwaps((r) => oncall.expireSwapRequests([r], T)), (v) => oncall.expireSwapRequests([swap], v)],
  isPlannable: onPolicies((p) => oncall.isPlannable(p)),
  buildPlan: [...onPolicies((p) => oncall.buildPlan(p, T, options)), (v) => oncall.buildPlan(policy, v, options), (v) => oncall.buildPlan(policy, T, { repeatPauseMin: v })],
  startEscalation: [...onPolicies((p) => oncall.startEscalation(p, T)), (v) => oncall.startEscalation(policy, v)],
  acknowledge: [...onStates((s) => oncall.acknowledge(s, T)), (v) => oncall.acknowledge(state, v)],
  markResolved: [...onStates((s) => oncall.markResolved(s, T)), (v) => oncall.markResolved(state, v)],
  stateProblem: onStates((s) => oncall.stateProblem(s)),
  pendingSteps: [
    ...onPolicies((p) => oncall.pendingSteps(p, state, options)),
    ...onStates((s) => oncall.pendingSteps(policy, s, options)),
    (v) => oncall.pendingSteps(policy, state, { ...options, repeatPauseMin: v }),
  ],
  applyStepPatch: onStates((s) => oncall.applyStepPatch(s, patch)),
  nextStep: [
    ...onPolicies((p) => oncall.nextStep(p, state, T, options)),
    ...onStates((s) => oncall.nextStep(policy, s, T, options)),
    (v) => oncall.nextStep(policy, state, v, options),
    (v) => oncall.nextStep(policy, state, T, { ...options, repeatPauseMin: v }),
  ],
  snapshotPolicy: [...onPolicies((p) => oncall.snapshotPolicy(p, options)), (v) => oncall.snapshotPolicy(policy, { repeatPauseMin: v })],
  readSnapshot: onPolicies((p) => oncall.readSnapshot({ ...p, policyId: p.id, repeatPauseMin: 20 })),
  snapshotPlan: onPolicies((p) => oncall.snapshotPlan({ policyId: p.id, version: p.version, repeatTimes: p.repeatTimes, repeatPauseMin: 20, levels: p.levels })),
  lookupStep: [
    ...onPolicies((p) => oncall.lookupStep({ ...p, policyId: p.id, repeatPauseMin: 20 }, 1, { planBase: 0 })),
    (v) => oncall.lookupStep(oncall.snapshotPolicy(policy, options), v, { planBase: 0 }),
    (v) => oncall.lookupStep(oncall.snapshotPolicy(policy, options), 3, { planBase: v }),
    (v) => oncall.lookupStep(oncall.snapshotPolicy(policy, options), 3, { planBase: 0, expect: { policyId: 'p', version: v } }),
  ],
  isSnapshotId: [],
  snapshotText: onPolicies((p) => oncall.snapshotText({ policyId: p.id, version: p.version, repeatTimes: p.repeatTimes, repeatPauseMin: 20, levels: p.levels })),
  snapshotBytes: onPolicies((p) => oncall.snapshotBytes({ policyId: p.id, version: p.version, repeatTimes: p.repeatTimes, repeatPauseMin: 20, levels: p.levels })),
  restartPlan: onStates((s) => oncall.restartPlan({ ...s, finished: true })),
  snooze: [...onStates((s) => oncall.snooze(s, 'u', T, 5)), (v) => oncall.snooze(state, 'u', v, 5), (v) => oncall.snooze(state, 'u', T, v)],
  isSnoozed: [...onStates((s) => oncall.isSnoozed(s, 'u', T)), (v) => oncall.isSnoozed(state, 'u', v)],
  isMutedBySnooze: [
    ...onStates((s) => oncall.isMutedBySnooze(s, 'u', { index: 1, cycle: 1 }, T, 'repeat_cycles')),
    (v) => oncall.isMutedBySnooze(state, 'u', { index: v, cycle: v }, T, 'repeat_cycles'),
    (v) => oncall.isMutedBySnooze(state, 'u', { index: 1, cycle: 1 }, v, 'repeat_cycles'),
  ],
  resolveTargets: [...onContext((c) => oncall.resolveTargets(policy.levels[0]?.targets ?? [], T, c)), (v) => oncall.resolveTargets(policy.levels[0]?.targets ?? [], v, ctx)],
  policyWarnings: [...onPolicies((p) => oncall.policyWarnings(p, T, ctx)), ...onContext((c) => oncall.policyWarnings(policy, T, c)), (v) => oncall.policyWarnings(policy, v, ctx)],
  simulate: [
    ...onPolicies((p) => oncall.simulate(p, T, options, ctx)),
    ...onContext((c) => oncall.simulate(policy, T, options, c)),
    (v) => oncall.simulate(policy, v, options, ctx),
    (v) => oncall.simulate(policy, T, { repeatPauseMin: v }, ctx),
  ],
  adminsInstead: [(v) => oncall.adminsInstead(['a', 'b'], v), (v) => oncall.adminsInstead(Array.from({ length: 5000 }, (_, i) => `a${i % 7}`), v)],
  validatePolicy: onPolicies((p) => oncall.validatePolicy(p, known)),
  validateSchedule: onSchedules((s) => oncall.validateSchedule(s, known)),
  isValidTimeZone: [],
  localToUtc: [(v) => oncall.localToUtc(v, 0, 'Europe/Berlin'), (v) => oncall.localToUtc(20_000, v, 'Europe/Berlin')],
};

test('N1: every exported function has an entry in the fuzz table', () => {
  const exported = Object.entries(oncall).flatMap(([name, value]) => (typeof value === 'function' ? [name] : []));
  assert.deepEqual(exported.sort(), Object.keys(calls).sort());
});

for (const [name, list] of Object.entries(calls)) {
  if (list.length === 0) continue;
  test(`N1: ${name} returns or fails with the typed error, in a bounded number of steps, for malformed numbers`, () => {
    for (const [i, call] of list.entries()) for (const v of BAD) survives(`${name}[${i}](${v})`, () => call(v));
  });
}

test('N1: a malformed argument is always refused, never worked with', () => {
  const targets = policy.levels[0]?.targets ?? [];
  const instants: Record<string, (v: number) => unknown> = {
    'acknowledge.now': (v) => oncall.acknowledge(state, v),
    'markResolved.now': (v) => oncall.markResolved(state, v),
    'startEscalation.startedAt': (v) => oncall.startEscalation(policy, v),
    'buildPlan.startedAt': (v) => oncall.buildPlan(policy, v, options),
    'nextStep.now': (v) => oncall.nextStep(policy, state, v, options),
    'snooze.now': (v) => oncall.snooze(state, 'u', v, 5),
    'isSnoozed.now': (v) => oncall.isSnoozed(state, 'u', v),
    'isMutedBySnooze.now': (v) => oncall.isMutedBySnooze(state, 'u', { index: 1, cycle: 1 }, v, 'nothing_in_escalation'),
    'resolveTargets.at': (v) => oncall.resolveTargets([], v, ctx),
    'resolveTargets.at (targets)': (v) => oncall.resolveTargets(targets, v, ctx),
    'policyWarnings.at': (v) => oncall.policyWarnings({ ...policy, levels: [] }, v, ctx),
    'simulate.startedAt': (v) => oncall.simulate(policy, v, options, ctx),
    'onCallAt.t': (v) => oncall.onCallAt(good, v),
    'onCallLookup.from': (v) => oncall.onCallLookup(good, v, T),
    'onCallLookup.to': (v) => oncall.onCallLookup(good, T, v),
    'onCallLookup.t': (v) => oncall.onCallLookup(good, T, T + DAY)(v),
    'nextShift.after': (v) => oncall.nextShift(good, 'a', v, DAY),
    'remindersDue.since': (v) => oncall.remindersDue(good, v, MAX_INSTANT),
    'remindersDue.until': (v) => oncall.remindersDue(good, 0, v),
    'reminderForNewShift.shiftStart': (v) => oncall.reminderForNewShift('a', v, T),
    'reminderForNewShift.now': (v) => oncall.reminderForNewShift('a', T, v),
    'createSwapRequest.now': (v) => oncall.createSwapRequest(good, { ...swap, endsAt: 0 }, [], v),
    'acceptSwap.now': (v) => oncall.acceptSwap(good, { ...swap, status: 'declined' }, 'a', v),
    'declineSwap.now': (v) => oncall.declineSwap({ ...swap, status: 'declined' }, 'a', v),
    'cancelSwap.now': (v) => oncall.cancelSwap({ ...swap, status: 'declined' }, 'c', v),
    'expireSwapRequests.now': (v) => oncall.expireSwapRequests([], v),
    'timeline.from': (v) => oncall.timeline(good, v, T),
    'timeline.to': (v) => oncall.timeline(good, T, v),
    'layerTimeline.to': (v) => oncall.layerTimeline(good, 'primary', T, v),
    'overrideTimeline.to': (v) => oncall.overrideTimeline(good, T, v),
    'effectiveTimeline.to': (v) => oncall.effectiveTimeline(good, 'primary', T, v),
    'sameInBothLayers.to': (v) => oncall.sameInBothLayers(good, T, v),
    'criticalOnlyIntervals.to': (v) => oncall.criticalOnlyIntervals({ ...good, layers: [] }, 'primary', T, v),
    'calendarEvents.to': (v) => oncall.calendarEvents(good, T, v),
  };
  for (const [name, call] of Object.entries(instants)) {
    for (const v of BAD) assert.throws(() => counted(BUDGET, () => call(v)), { name: 'OnCallError', code: 'bad_instant' }, `${name} = ${v}`);
    assert.throws(() => call(-1), { name: 'OnCallError', code: 'bad_instant' }, name);
  }
  const durations: Record<string, (v: number) => unknown> = {
    'nextShift.horizonMs': (v) => oncall.nextShift(good, 'a', T, v),
    'remindersDue.leadMs': (v) => oncall.remindersDue(good, T, T, v),
    'reminderForNewShift.leadMs': (v) => oncall.reminderForNewShift('a', T, T, v),
    'snooze.minutes': (v) => oncall.snooze(state, 'u', T, v),
    'localToUtc.msOfDay': (v) => oncall.localToUtc(20_000, v, 'UTC'),
  };
  for (const [name, call] of Object.entries(durations)) {
    for (const v of BAD) assert.throws(() => counted(BUDGET, () => call(v)), { name: 'OnCallError', code: 'bad_duration' }, `${name} = ${v}`);
  }
  assert.throws(() => oncall.nextShift(good, 'a', T, -1), { name: 'OnCallError', code: 'bad_duration' });
  assert.equal(oncall.nextShift(good, 'a', T, 0), null);
  for (const v of BAD) assert.throws(() => oncall.localToUtc(v, 0, 'UTC'), { name: 'OnCallError', code: 'bad_day' }, String(v));
});

test('N1: valid extremes are computed within the budget too', () => {
  for (const offsetDays of [MAX_OFFSET_DAYS, -MAX_OFFSET_DAYS]) {
    for (const rotationDays of [1, 366]) {
      const s: Schedule = { ...good, layers: [{ ...primary, offsetDays, rotationDays }], overrides: [], vacations: [] };
      for (const t of [0, T, MAX_INSTANT]) {
        const { value, steps } = counted(BUDGET, () => oncall.onCallAt(s, t));
        assert.notEqual(value.userId, null, `offset ${offsetDays}, rotation ${rotationDays}, at ${t}`);
        assert.ok(steps < 200, `${steps} steps`);
        counted(BUDGET, () => oncall.calendarEvents(s, t, t));
        counted(BUDGET, () => oncall.calendarEvents(s, Math.max(t - DAY, 0), t));
        counted(BUDGET, () => oncall.nextShift(s, 'a', t, 2 * DAY));
      }
    }
  }
});

test('N1: the offset bound holds in validation and at run time, on both sides', () => {
  const at = (offsetDays: number): Schedule => ({ ...good, overrides: [], vacations: [], layers: [{ ...primary, offsetDays }] });
  for (const v of [MAX_OFFSET_DAYS, -MAX_OFFSET_DAYS, 0]) {
    assert.deepEqual(oncall.validateSchedule(at(v), known), []);
    assert.equal(oncall.onCallAt(at(v), T).nobody, undefined);
  }
  for (const v of [...BAD, MAX_OFFSET_DAYS + 1, -MAX_OFFSET_DAYS - 1]) {
    assert.deepEqual(oncall.validateSchedule(at(v), known), [{ path: 'layers[0].offsetDays', code: 'bad_offset_days' }], String(v));
    assert.equal(oncall.onCallAt(at(v), T).nobody, 'invalid_layer', String(v));
  }
});

test('N1: validation refuses every malformed number the run time refuses', () => {
  for (const [field, make] of Object.entries(schedules)) {
    for (const v of BAD) assert.notDeepEqual(oncall.validateSchedule(make(v), known), [], `${field} = ${v}`);
  }
  for (const [field, make] of Object.entries(policies)) {
    for (const v of BAD.filter((x) => field !== 'version' || x !== 1e15)) {
      assert.notDeepEqual(oncall.validatePolicy(make(v), known), [], `${field} = ${v}`);
      assert.equal(oncall.isPlannable(make(v)), false, `${field} = ${v}`);
    }
  }
});

test('every limit is listed for the owner and is a safe integer', () => {
  const exported = Object.entries(oncall).filter(([name]) => /^(MAX|MIN)_/.test(name));
  assert.deepEqual(Object.fromEntries(exported), { ...LIMITS });
  for (const [name, v] of Object.entries(LIMITS)) assert.ok(Number.isSafeInteger(v), name);
  assert.equal(MAX_RANGE_MS, 731 * DAY);
});

test('errors are typed, never RangeError, and carry no value', () => {
  const e = new OnCallError('bad_instant', 'now');
  assert.ok(!(e instanceof RangeError));
  assert.deepEqual([e.name, e.code, e.field, e.message], ['OnCallError', 'bad_instant', 'now', 'oncall: bad_instant (now)']);
  assert.throws(() => oncall.onCallAt(good, -MINUTE), { name: 'OnCallError', code: 'bad_instant', field: 't' });
});

test('a missing zone, day or time is an error: Intl would take the zone of the host', () => {
  assert.equal(oncall.isValidTimeZone(undefined), false);
  assert.equal(oncall.isValidTimeZone(''), false);
  assert.equal(oncall.isValidTimeZone('Europe/Berlin'), true);
  assert.throws(() => oncall.localToUtc(1, 0, 'Mars/Base'), { name: 'OnCallError', code: 'bad_zone' });
  assert.throws(() => oncall.localToUtc(1, DAY + 1, 'UTC'), { name: 'OnCallError', code: 'bad_duration' });
  assert.throws(() => oncall.localToUtc(1, -1, 'UTC'), { name: 'OnCallError', code: 'bad_duration' });
  assert.equal(oncall.localToUtc(1, DAY, 'UTC'), 2 * DAY);
  assert.throws(() => oncall.localToUtc(1e7, 0, 'UTC'), { name: 'OnCallError', code: 'bad_day' });
  const s: Schedule = { ...good };
  Reflect.deleteProperty(s, 'timezone');
  assert.deepEqual(oncall.scheduleConfigProblems(s), [{ path: 'timezone', code: 'bad_timezone' }]);
  assert.deepEqual(oncall.scheduleConfigProblems({ ...good, anchorDate: '0026-03-02' }), [{ path: 'anchorDate', code: 'bad_anchor_date' }]); // Date.UTC would read it as 1926
  assert.deepEqual(oncall.scheduleConfigProblems({ ...good, anchorDate: '1969-12-29' }), [{ path: 'anchorDate', code: 'bad_anchor_date' }]);
  assert.deepEqual(oncall.scheduleConfigProblems({ ...good, anchorDate: '1970-01-05' }), []); // the first Monday
});

/** Values that come from outside the type system: removed or unknown. */
function broken<T extends object>(source: T, key: keyof T & string, value: unknown): T {
  const copy = { ...source };
  if (value === undefined) Reflect.deleteProperty(copy, key);
  else Reflect.set(copy, key, value);
  return copy;
}

test('N4: rules are checked at run time: a missing or unknown value is an invalid schedule, never a default', () => {
  const free: Schedule = { ...good, overrides: [], vacations: [], layers: [{ ...primary, restrictions: [] }, reserve] };
  for (const key of ['samePersonBothLayers'] as const) {
    for (const value of [undefined, null, '', 'default', 1, true]) {
      const s: Schedule = { ...free, rules: broken(rules, key, value) };
      assert.deepEqual(oncall.scheduleConfigProblems(s).map((p) => `${p.path}:${p.code}`), [`rules.${key}:bad_rule`]);
      assert.ok(oncall.validateSchedule(s, known).some((i) => i.path === `rules.${key}` && i.code === 'bad_rule'));
      for (const kind of ['primary', 'secondary'] as const) assert.equal(oncall.onCallAt(s, T, kind).nobody, 'invalid_schedule', `${key} = ${String(value)}`);
    }
  }
  for (const value of [undefined, null, 'x']) {
    const s = broken(free, 'rules', value);
    assert.equal(oncall.scheduleConfigProblems(s).length, 1);
    for (const kind of ['primary', 'secondary'] as const) assert.equal(oncall.onCallAt(s, T, kind).nobody, 'invalid_schedule');
    assert.equal(oncall.validateSchedule(s, known).length, 1);
    assert.deepEqual(oncall.createSwapRequest(s, swap, [], T), { ok: false, error: 'oncall.swap.invalid_schedule' });
  }
});

test('N4: missing lists are problems and never crash the engine', () => {
  for (const key of ['layers', 'overrides', 'vacations'] as const) {
    for (const value of [undefined, null, 'x', {}]) {
      const s = broken(good, key, value);
      assert.ok(oncall.scheduleConfigProblems(s).some((p) => p.path === key && p.code === 'not_a_list'));
      assert.equal(oncall.onCallAt(s, T + 5 * DAY).nobody, 'invalid_schedule');
      assert.ok(oncall.validateSchedule(s, known).some((i) => i.path === key));
      oncall.ignoredEntries(s);
    }
  }
  assert.equal(oncall.onCallAt({ ...good, overrides: [], layers: [broken(primary, 'members', undefined)] }, T).nobody, 'invalid_layer');
  assert.equal(oncall.onCallAt({ ...good, overrides: [], layers: [{ ...primary, members: ['a', ''] }] }, T).nobody, 'invalid_layer');
});

test('N4: snooze mode, onNobody, severity, onPolicyChange and layer kind are checked at run time', () => {
  const targets = policy.levels[0]?.targets ?? [];
  const bad = { name: 'OnCallError', code: 'bad_option' };
  const mode: { mutes: oncall.SnoozeMutes } = { mutes: 'repeat_cycles' };
  for (const value of [undefined, null, '', 'all']) {
    assert.throws(() => oncall.resolveTargets(targets, T, broken(ctx, 'onNobody', value)), { ...bad, field: 'onNobody' });
    assert.throws(() => oncall.resolveTargets(targets, T, broken(ctx, 'severity', value)), { ...bad, field: 'severity' });
    assert.throws(() => oncall.simulate({ ...policy, levels: [] }, T, options, broken(ctx, 'onNobody', value)), bad);
    assert.throws(() => oncall.policyWarnings({ ...policy, levels: [] }, T, broken(ctx, 'severity', value)), bad);
    assert.throws(() => oncall.nextStep(policy, state, T, broken(options, 'onPolicyChange', value)), { ...bad, field: 'onPolicyChange' });
    assert.throws(() => oncall.pendingSteps(policy, state, broken(options, 'onPolicyChange', value)), { ...bad, field: 'onPolicyChange' });
    assert.throws(() => oncall.nextStep(policy, state, T, broken(options, 'repeatPauseMin', value)), { ...bad, field: 'repeatPauseMin' });
    // also for a person who is not snoozed: the mistake must not wait for the first snooze
    const { mutes } = broken(mode, 'mutes', value);
    assert.throws(() => oncall.isMutedBySnooze(state, 'nobody', { index: 1, cycle: 1 }, T, mutes), { ...bad, field: 'mutes' });
    const severity = broken(ctx, 'severity', value).severity;
    assert.throws(() => oncall.pagesAllowed({ userId: 'a', source: 'layer', criticalOnly: false }, severity), { ...bad, field: 'severity' });
    if (value !== undefined) {
      const { kind } = broken(primary, 'kind', value);
      assert.throws(() => oncall.onCallAt(good, T, kind), { ...bad, field: 'kind' });
      assert.throws(() => oncall.layerTimeline(good, kind, T, T + 1), { ...bad, field: 'kind' });
      assert.throws(() => oncall.effectiveTimeline(good, kind, T, T + 1), { ...bad, field: 'kind' });
      assert.throws(() => oncall.criticalOnlyIntervals(good, kind, T, T + 1), { ...bad, field: 'kind' });
      assert.throws(() => oncall.calendarEvents(good, T, T + 1, undefined, kind), { ...bad, field: 'kind' });
      assert.throws(() => oncall.nextShift(good, 'a', T, DAY, kind), { ...bad, field: 'kind' });
      assert.throws(() => oncall.remindersDue(good, T, T + 1, undefined, kind), { ...bad, field: 'kind' });
    }
  }
});

test('malformed overrides, vacations and restrictions are skipped towards paging somebody, and listed', () => {
  const s: Schedule = {
    ...good,
    overrides: [{ ...override, endsAt: Infinity }, override, { ...override, id: '' }, broken(override, 'kind', 'other'), { ...override, createdAt: Number.NaN }, { ...override, userId: '' }],
    vacations: [vacation, { ...vacation, endsAt: vacation.startsAt }, { ...vacation, userId: '' }],
    layers: [{ ...primary, restrictions: [{ type: 'critical_only', from: '00:00', to: '00:00' }, { type: 'critical_only', from: '00:00', to: '24:00' }] }, reserve],
  };
  assert.deepEqual(oncall.ignoredEntries(s), ['overrides[0]', 'overrides[2]', 'overrides[3]', 'overrides[4]', 'overrides[5]', 'vacations[1]', 'vacations[2]', 'layers[0].restrictions[0]']);
  assert.deepEqual(oncall.ignoredEntries(good), []);
  assert.equal(oncall.onCallAt(s, T + 2 * HOUR).userId, 'z');
  assert.equal(oncall.onCallAt(s, T + 2 * DAY).userId, 'b'); // the endless override is not in force
  const r = oncall.resolveTargets([{ type: 'schedule', scheduleId: 's1', layer: 'primary' }], T, { ...ctx, schedules: { s1: s } });
  assert.deepEqual(r.warnings, [{ code: 'ignored_entries', scheduleId: 's1', paths: oncall.ignoredEntries(s) }]);
  const many: Schedule = { ...good, vacations: Array.from({ length: 50 }, () => ({ ...vacation, endsAt: 0 })) };
  assert.equal(oncall.ignoredEntries(many).length, LIMITS.MAX_REPORTED_PATHS);
  const odd = { ...primary, restrictions: [broken({ type: 'critical_only', from: '00:00', to: '24:00' } as const, 'type', 'never')] };
  assert.equal(oncall.onCallAt({ ...good, overrides: [], layers: [odd] }, T).criticalOnly, false); // an unknown restriction does not mute
  const eleven = { ...primary, restrictions: Array.from({ length: 11 }, (_, i) => ({ type: 'critical_only' as const, from: `${String(i).padStart(2, '0')}:00`, to: `${String(i).padStart(2, '0')}:30` })) };
  assert.deepEqual(oncall.ignoredEntries({ ...good, layers: [eleven] }), ['layers[0].restrictions[10]']);
  assert.equal(oncall.criticalOnlyIntervals({ ...good, layers: [eleven] }, 'primary', T, T + DAY).length, 10);
});

test('elements of JSON columns may be anything: a target or a restriction that is not an object is skipped and reported', () => {
  for (const junk of [null, 5, 'x']) {
    const window = { type: 'critical_only', from: '00:00', to: '24:00' } as const;
    const restrictions = [window, window];
    Reflect.set(restrictions, 0, junk);
    const s: Schedule = { ...good, overrides: [], layers: [{ ...primary, restrictions }] };
    assert.deepEqual(oncall.ignoredEntries(s), ['layers[0].restrictions[0]']);
    assert.equal(oncall.onCallAt(s, T).criticalOnly, true);
    assert.deepEqual(oncall.validateSchedule(s, known).map((i) => i.path), ['layers[0].restrictions[0]']);
    const user = { type: 'user', userId: 'a' } as const;
    const targets = [user, user];
    Reflect.set(targets, 0, junk);
    const { recipients } = oncall.resolveTargets(targets, T, ctx);
    assert.deepEqual(recipients.map((r) => (r.type === 'nobody' ? r.reason : r.type)), ['invalid_target', 'user']);
    assert.deepEqual(oncall.validatePolicy({ ...policy, levels: [{ delayMin: 0, targets }] }, known), [{ path: 'levels[0].targets[0].type', code: 'bad_target_type' }]);
    const levels = [...policy.levels];
    Reflect.set(levels, 0, junk);
    assert.equal(oncall.isPlannable({ ...policy, levels }), false);
  }
});

// S1: the work of one call, which is the same on every machine, counted as zone lookups and as reads of the stored overrides, vacations and restrictions.
function work<T>(limits: { zones: number; reads: number }, run: (watch: <O extends object>(o: O) => O) => T): { value: T; zones: number; reads: number } {
  const proto = Intl.DateTimeFormat.prototype;
  const original = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let zones = 0;
  let reads = 0;
  const watch = <O extends object>(o: O): O =>
    new Proxy(o, {
      get: (target, key, receiver): unknown => {
        if (++reads > limits.reads) throw new StepLimit(`more than ${limits.reads} reads`);
        return Reflect.get(target, key, receiver);
      },
    });
  proto.formatToParts = function (this: Intl.DateTimeFormat, ...args: Parameters<Intl.DateTimeFormat['formatToParts']>) {
    if (++zones > limits.zones) throw new StepLimit(`more than ${limits.zones} zone lookups`);
    return original.apply(this, args);
  };
  try {
    const value = run(watch);
    return { value, zones, reads };
  } finally {
    proto.formatToParts = original;
  }
}

const N = LIMITS.MAX_OVERRIDES;
/** The read budgets scale with the stored lists: V follows the owner's calendar capacity decision (docs/DECISIONS.md 2027-01-01). */
const V = LIMITS.MAX_VACATIONS;
const everyMin = (i: number): { startsAt: number; endsAt: number } => ({ startsAt: T + i * 5 * HOUR, endsAt: T + i * 5 * HOUR + 3 * HOUR });

/** A schedule at every limit: 2000 overrides, 2000 vacations, 10 restrictions per layer. */
function fullSchedule(id: string, watch: <O extends object>(o: O) => O): Schedule {
  const restrictions = Array.from({ length: LIMITS.MAX_RESTRICTIONS }, (_, i) => watch({ type: 'critical_only' as const, from: `${String(2 * i).padStart(2, '0')}:10`, to: `${String(2 * i).padStart(2, '0')}:20` }));
  return {
    ...good,
    id,
    layers: [
      { ...primary, rotationDays: 1, restrictions },
      { ...reserve, rotationDays: 1, restrictions },
    ],
    overrides: Array.from({ length: N }, (_, i): Override => watch({ ...override, id: `o${i}`, createdAt: i, ...everyMin(i) })),
    vacations: Array.from({ length: LIMITS.MAX_VACATIONS }, (_, i): Vacation => watch({ userId: i % 2 === 0 ? 'b' : 'x', ...everyMin(i) })),
  };
}

test('S1: the largest simulation prepares each schedule once: the work does not multiply by the number of lookups', () => {
  // 20 levels x 21 cycles x 20 targets (both layers of 10 schedules) = 8400 lookups, a day apart
  const cost = work({ zones: 6500, reads: 10 * (45 * N + 8 * V) }, (watch) => {
    const schedules = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`s${i}`, fullSchedule(`s${i}`, watch)]));
    const targets = Array.from({ length: LIMITS.MAX_TARGETS_PER_LEVEL }, (_, j) => ({ type: 'schedule' as const, scheduleId: `s${j >> 1}`, layer: j % 2 === 0 ? ('primary' as const) : ('secondary' as const) }));
    const largest: Policy = { id: 'big', version: 1, repeatTimes: LIMITS.MAX_REPEAT_TIMES, levels: Array.from({ length: LIMITS.MAX_LEVELS }, () => ({ delayMin: LIMITS.MAX_DELAY_MIN, targets })) };
    return oncall.simulate(largest, T, { repeatPauseMin: LIMITS.MAX_REPEAT_PAUSE_MIN }, { schedules, severity: 'warning', onNobody: 'skip' });
  });
  assert.equal(cost.value.rows.length, 420);
  assert.ok(cost.value.rows.every((r) => r.recipients.length > 0));
  assert.ok(cost.zones > 400 && cost.reads > 10 * N, 'the counters count');
});

test('S1: one lookup only passes over the stored lists, it does not flatten them', () => {
  const targets = [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'schedule', scheduleId: 's1', layer: 'secondary' }] as const;
  for (const at of [T, T + HOUR, T + 100 * DAY + HOUR]) {
    work({ zones: 60, reads: 2 * N + 1.5 * V }, (watch) => oncall.onCallAt(fullSchedule('s1', watch), at));
    work({ zones: 60, reads: 2.5 * N + 2.5 * V }, (watch) => oncall.onCallAt(fullSchedule('s1', watch), at, 'secondary'));
    work({ zones: 60, reads: 11 * N + 8 * V }, (watch) => oncall.resolveTargets(targets, at, { schedules: { s1: fullSchedule('s1', watch) }, severity: 'critical', onNobody: 'skip' }));
  }
});

test('S1: policyWarnings prepares a schedule once for all levels', () => {
  const levels = Array.from({ length: LIMITS.MAX_LEVELS }, (_, i) => ({ delayMin: 1, targets: [{ type: 'schedule' as const, scheduleId: 's1', layer: i % 2 === 0 ? ('primary' as const) : ('secondary' as const) }] }));
  work({ zones: 60, reads: 11 * N + 8 * V }, (watch) => oncall.policyWarnings({ ...policy, levels }, T, { ...ctx, schedules: { s1: fullSchedule('s1', watch) } }));
});

test('onCallLookup gives the answers of onCallAt over its whole range, ends included, and refuses anything outside', () => {
  const zones: ZoneCache = new Map();
  for (const timezone of ['Europe/Berlin', 'Australia/Lord_Howe', 'America/Sao_Paulo']) {
    const s: Schedule = { ...fullSchedule('s1', (o) => o), timezone, overrides: [override, { ...override, id: 'p', startsAt: T + 3 * DAY, endsAt: T + 3 * DAY + HOUR }], vacations: [vacation] };
    const from = T - DAY;
    const to = T + 40 * DAY;
    const lookup = oncall.onCallLookup(s, from, to, zones);
    for (const kind of ['primary', 'secondary'] as const) {
      for (let t = from; t <= to; t += 4 * HOUR + 7 * MINUTE) assert.deepEqual(lookup(t, kind), oncall.onCallAt(s, t, kind), `${timezone} ${t}`);
      for (const t of [from, to, T, T + DAY - 1, T + DAY]) assert.deepEqual(lookup(t, kind), oncall.onCallAt(s, t, kind), `${timezone} ${t}`);
    }
    assert.throws(() => lookup(from - 1), { name: 'OnCallError', code: 'bad_instant', field: 't' });
    assert.throws(() => lookup(to + 1), { name: 'OnCallError', code: 'bad_instant', field: 't' });
  }
  // an override and a vacation that touch the range with one millisecond only
  const edge: Schedule = { ...good, overrides: [{ ...override, startsAt: T + DAY, endsAt: T + 2 * DAY }], vacations: [] };
  assert.deepEqual([T + DAY - 1, T + DAY].map((t) => oncall.onCallLookup(edge, T, t)(t).userId), ['b', 'z']);
  assert.deepEqual([T + DAY - 1, T + DAY].map((t) => oncall.onCallAt(edge, t).userId), ['b', 'z']);
  assert.deepEqual([T + 2 * DAY - 1, T + 2 * DAY].map((t) => oncall.onCallLookup(edge, t, t + DAY)(t).userId), ['z', 'b']);
  const away: Schedule = { ...good, overrides: [], vacations: [{ userId: 'b', startsAt: T, endsAt: T + DAY }] };
  assert.deepEqual([T - 1, T, T + DAY - 1, T + DAY].map((t) => oncall.onCallAt(away, t).userId), ['b', 'c', 'c', 'b']);
  assert.throws(() => oncall.onCallLookup(good, 0, MAX_RANGE_MS + 1), { name: 'OnCallError', code: 'range_too_long' });
});

test('a zone view gives the offsets of the zone, also around every transition and across days that do not exist', () => {
  const cases: [string, number, number][] = [
    ['Europe/Berlin', Date.UTC(2026, 2, 27), Date.UTC(2026, 3, 1)],
    ['Europe/Berlin', Date.UTC(2026, 9, 23), Date.UTC(2026, 9, 28)],
    ['America/Sao_Paulo', Date.UTC(2018, 10, 2), Date.UTC(2018, 10, 7)],
    ['America/St_Johns', Date.UTC(2006, 9, 27), Date.UTC(2006, 10, 1)], // at 00:01 local
    ['Australia/Lord_Howe', Date.UTC(2026, 3, 3), Date.UTC(2026, 3, 8)],
    ['Pacific/Apia', Date.UTC(2011, 11, 28), Date.UTC(2012, 0, 2)],
    ['Africa/Casablanca', Date.UTC(2026, 1, 13), Date.UTC(2026, 1, 18)],
    ['UTC', -2 * DAY, DAY],
  ];
  for (const [name, from, to] of cases) {
    const zone = zoneView(name);
    for (let t = from; t < to; t += 7 * MINUTE + 1) assert.equal(zone.offsetAt(t), zoneOffsetMs(t, name), `${name} ${t}`);
  }
});
