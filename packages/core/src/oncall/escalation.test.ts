import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_REPEAT_TIMES,
  MINUTE,
  acknowledge,
  applyStepPatch,
  buildPlan,
  isMutedBySnooze,
  isPlannable,
  isSnoozed,
  markResolved,
  nextStep,
  pendingSteps,
  resolveTargets,
  simulate,
  snooze,
  startEscalation,
} from './index.ts';
import type { EscalationState, Policy, ResolveContext, Schedule, ScheduleRules } from './index.ts';

const t0 = Date.UTC(2026, 3, 10, 12, 0); // a Friday, 12:00 UTC
const at = (min: number): number => t0 + min * MINUTE;
const opts = { repeatPauseMin: 20 };

// R2: level 1 at once, level 2 after 5 min, level 3 after 10 more; the last level stores a delay of 0.
const policy: Policy = {
  id: 'p1',
  version: 1,
  repeatTimes: 1,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: 'u1' }] },
    { delayMin: 10, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'channel', channelId: 'ch1' }] },
    { delayMin: 0, targets: [{ type: 'user', userId: 'u3' }] },
  ],
};

const RULES: ScheduleRules = { dowNumbering: 'sunday0', overridesApplyTo: 'primary', overlapWinner: 'newer', samePersonBothLayers: 'allow' };
const schedule: Schedule = {
  id: 's1',
  timezone: 'UTC',
  handoffDow: 1,
  handoffTime: '00:00',
  anchorDate: '2026-04-06',
  rules: RULES,
  layers: [{ kind: 'primary', rotationDays: 7, members: ['p1', 'p2'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '12:00', to: '13:00' }] }],
  overrides: [],
  vacations: [],
};
const ctx: ResolveContext = { schedules: { s1: schedule }, severity: 'critical', onNobody: 'skip' };

function sent(state: EscalationState, now: number, p: Policy = policy): { state: EscalationState; index: number } {
  const n = nextStep(p, state, now, opts);
  assert.equal(n.kind, 'send');
  if (n.kind !== 'send') throw new Error('unreachable');
  return { state: n.state, index: n.step.index };
}

test('plan lists (at, level, targets) with the explicit repeat pause after the last level', () => {
  const plan = buildPlan(policy, t0, opts);
  assert.deepEqual(plan.map((p) => [p.index, p.cycle, p.level, (p.at - t0) / MINUTE]), [
    [0, 0, 1, 0],
    [1, 0, 2, 5],
    [2, 0, 3, 15],
    [3, 1, 1, 35], // 5 + 10 for levels 1-2, then the pause of 20; the delay of the last level is not used
    [4, 1, 2, 40],
    [5, 1, 3, 50],
  ]);
  assert.deepEqual(plan[1]?.targets, policy.levels[1]?.targets);
  assert.equal((buildPlan(policy, t0, { repeatPauseMin: 60 })[3]?.at ?? 0) - t0, 75 * MINUTE);
  assert.equal(buildPlan({ ...policy, repeatTimes: 0 }, t0, opts).length, 3);
  assert.equal(buildPlan({ ...policy, repeatTimes: 2 }, t0, opts).length, 9);
  assert.deepEqual(buildPlan({ ...policy, levels: [] }, t0, opts), []);
});

test('the last level needs no delay: any value, 0 included, gives the same plan', () => {
  const a = buildPlan(policy, t0, opts);
  const b = buildPlan({ ...policy, levels: policy.levels.map((l, i) => (i === 2 ? { ...l, delayMin: 999 } : l)) }, t0, opts);
  assert.deepEqual(a, b);
});

test('the repeat pause is required and must be a sane number', () => {
  assert.throws(() => buildPlan(policy, t0, { repeatPauseMin: -1 }), RangeError);
  assert.throws(() => buildPlan(policy, t0, { repeatPauseMin: Number.NaN }), RangeError);
  assert.throws(() => nextStep(policy, startEscalation(policy, t0), t0, { repeatPauseMin: Number.NaN }), RangeError);
  assert.equal(buildPlan(policy, t0, { repeatPauseMin: 0 })[3]?.at, at(15)); // a zero pause is a decision, not an error
});

test('nextStep waits, sends one step at a time, stores escalated from the second step on, and ends', () => {
  let state = startEscalation(policy, t0);
  assert.deepEqual(nextStep(policy, state, t0 - 1, opts), { kind: 'wait', at: t0 });

  const first = nextStep(policy, state, t0, opts);
  assert.equal(first.kind, 'send');
  if (first.kind !== 'send') return;
  assert.equal(first.step.level, 1);
  assert.equal(first.patch.set.escalated, false);
  assert.equal(first.patch.set.sentCount, 1);
  assert.equal(first.patch.set.lastSentAt, t0);
  assert.equal(first.patch.set.escalateAt, at(5));
  state = first.state;

  assert.deepEqual(nextStep(policy, state, at(4), opts), { kind: 'wait', at: at(5) });
  const second = nextStep(policy, state, at(5), opts);
  assert.equal(second.kind, 'send');
  if (second.kind !== 'send') return;
  assert.equal(second.step.level, 2);
  assert.equal(second.patch.set.escalated, true); // part of the decision: persisted before sending
  assert.equal(second.state.escalated, true);
  assert.equal(second.patch.set.escalateAt, at(15));
});

test('after an outage the levels do not fire in one burst: each delay counts from the actual send', () => {
  let state = startEscalation(policy, t0);
  state = sent(state, t0).state;
  // the worker was down for an hour: level 2 goes out now, level 3 waits its full delay from now
  const late = nextStep(policy, state, at(60), opts);
  assert.equal(late.kind, 'send');
  if (late.kind !== 'send') return;
  assert.equal(late.step.level, 2);
  assert.equal(late.patch.set.escalateAt, at(70));
  assert.deepEqual(nextStep(policy, late.state, at(60), opts), { kind: 'wait', at: at(70) });
  assert.deepEqual(nextStep(policy, late.state, at(69), opts), { kind: 'wait', at: at(70) });
  assert.equal(nextStep(policy, late.state, at(70), opts).kind, 'send');
  // the repeat pause counts from the real send of the last level too
  const third = sent(late.state, at(70));
  assert.equal(third.index, 2);
  assert.deepEqual(nextStep(policy, third.state, at(80), opts), { kind: 'wait', at: at(90) });
  assert.deepEqual(pendingSteps(policy, third.state, opts).map((p) => [p.index, (p.at - t0) / MINUTE]), [[3, 90], [4, 95], [5, 105]]);
});

test('the last step has no next escalate_at, and a finished plan is done', () => {
  const last = nextStep({ ...policy, repeatTimes: 0 }, { ...startEscalation(policy, t0), sentCount: 2, lastSentAt: at(5) }, at(15), opts);
  assert.equal(last.kind === 'send' && last.patch.set.escalateAt, null);
  const finished: EscalationState = { ...startEscalation(policy, t0), sentCount: 6, lastSentAt: at(50), escalated: true };
  assert.deepEqual(nextStep(policy, finished, at(600), opts), { kind: 'done' });
});

test('a repeated first level counts as an escalation too', () => {
  const state: EscalationState = { ...startEscalation(policy, t0), sentCount: 3, lastSentAt: at(15) };
  const r = nextStep(policy, state, at(35), opts);
  assert.equal(r.kind === 'send' && r.step.cycle, 1);
  assert.equal(r.kind === 'send' && r.patch.set.escalated, true);
});

test('a step is a compare-and-set: it applies once, and not after an ack, a resolve or another worker', () => {
  const state = startEscalation(policy, t0);
  const n = nextStep(policy, state, t0, opts);
  assert.equal(n.kind, 'send');
  if (n.kind !== 'send') return;
  assert.deepEqual(n.patch.expect, { sentCount: 0, acked: false, resolved: false });
  const applied = applyStepPatch(state, n.patch);
  assert.equal(applied?.sentCount, 1);
  assert.equal(applyStepPatch(applied as EscalationState, n.patch), null); // a second worker with the same decision loses
  assert.equal(applyStepPatch(acknowledge(state, t0), n.patch), null); // an ack that won the race
  assert.equal(applyStepPatch(markResolved(state, t0), n.patch), null);
});

test('ack cancels every future step, at any level, and is idempotent', () => {
  const state = startEscalation(policy, t0);
  assert.equal(pendingSteps(policy, state, opts).length, 6);
  const mid = sent(sent(state, t0).state, at(5)).state;
  assert.equal(pendingSteps(policy, mid, opts).length, 4);
  const acked = acknowledge(mid, at(7));
  assert.equal(acked.acked, true);
  assert.equal(acked.ackedAt, at(7));
  assert.deepEqual(pendingSteps(policy, acked, opts), []);
  assert.deepEqual(nextStep(policy, acked, at(500), opts), { kind: 'cancelled', reason: 'acked' });
  assert.equal(acknowledge(acked, at(9)).ackedAt, at(7));
  assert.equal(state.acked, false); // the input is not mutated
});

test('a resolved incident escalates no further', () => {
  const state = sent(startEscalation(policy, t0), t0).state;
  const done = markResolved(state, at(2));
  assert.deepEqual(nextStep(policy, done, at(500), opts), { kind: 'cancelled', reason: 'resolved' });
  assert.deepEqual(pendingSteps(policy, done, opts), []);
  assert.equal(markResolved(done, at(9)).resolvedAt, at(2));
});

test('an incident keeps the policy it started with: an edited policy is refused, not silently applied', () => {
  const state = startEscalation(policy, t0);
  const edited: Policy = { ...policy, version: 2 };
  assert.deepEqual(nextStep(edited, state, t0, opts), { kind: 'stale_policy', expectedVersion: 1, actualVersion: 2 });
  assert.equal(nextStep({ ...policy, id: 'other' }, state, t0, opts).kind, 'stale_policy');
  assert.equal(nextStep(policy, state, t0, opts).kind, 'send');
});

test('broken or unbounded policies are not planned: NaN and negative delays, too many repeats or levels', () => {
  const state = startEscalation(policy, t0);
  const broken: Policy[] = [
    { ...policy, levels: [{ delayMin: Number.NaN, targets: policy.levels[0]?.targets ?? [] }, ...policy.levels.slice(1)] },
    { ...policy, levels: [{ delayMin: -5, targets: policy.levels[0]?.targets ?? [] }, ...policy.levels.slice(1)] },
    { ...policy, levels: [{ delayMin: 0, targets: policy.levels[0]?.targets ?? [] }, ...policy.levels.slice(1)] }, // only the last level may have 0
    { ...policy, repeatTimes: MAX_REPEAT_TIMES + 1 },
    { ...policy, repeatTimes: 1.5 },
    { ...policy, levels: [] },
    { ...policy, levels: Array.from({ length: 21 }, () => ({ delayMin: 1, targets: [{ type: 'user' as const, userId: 'u' }] })) },
  ];
  for (const p of broken) {
    assert.equal(isPlannable(p), false);
    assert.deepEqual(nextStep(p, { ...state, policyId: p.id, policyVersion: p.version }, t0, opts), { kind: 'invalid_policy' });
    assert.deepEqual(buildPlan(p, t0, opts), []);
  }
  assert.equal(isPlannable(policy), true);
});

test('nextStep does arithmetic, it does not build the plan: reads stay constant however many repeats there are', () => {
  let reads = 0;
  const levels = new Proxy(
    Array.from({ length: 5 }, (_, i) => ({ delayMin: i === 4 ? 0 : 3, targets: [{ type: 'user' as const, userId: 'u' }] })),
    {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    },
  );
  const big: Policy = { id: 'big', version: 1, repeatTimes: MAX_REPEAT_TIMES, levels };
  let state = startEscalation(big, t0);
  reads = 0;
  const r = nextStep(big, state, t0, opts);
  assert.equal(r.kind, 'send');
  assert.ok(reads <= 40, `nextStep read ${reads} levels`); // a 105-step plan would read them hundreds of times
  state = sent(state, t0, big).state;
  assert.equal(state.sentCount, 1);
});

test('snooze mutes one person for N minutes, a shorter snooze never shortens a longer one, the plan is untouched', () => {
  const state = startEscalation(policy, t0);
  const snoozed = snooze(state, 'u1', t0, 30);
  assert.equal(isSnoozed(snoozed, 'u1', at(29)), true);
  assert.equal(isSnoozed(snoozed, 'u1', at(30)), false);
  assert.equal(isSnoozed(snoozed, 'u2', at(1)), false);
  assert.deepEqual(pendingSteps(policy, snoozed, opts), pendingSteps(policy, state, opts));
  assert.equal(nextStep(policy, snoozed, t0, opts).kind, 'send');
  assert.equal(snoozed.acked, false);
  assert.equal(snooze(state, 'u1', t0, 0), state);
  assert.equal(snooze(state, 'u1', t0, Number.NaN), state);
  const longer = snooze(snoozed, 'u1', at(1), 120);
  assert.equal(isSnoozed(longer, 'u1', at(100)), true);
  const shorter = snooze(longer, 'u1', at(2), 5);
  assert.equal(shorter, longer);
  assert.equal(isSnoozed(shorter, 'u1', at(100)), true);
});

test('what snooze mutes is a parameter: nothing, the repeat cycles only, or every step after the first', () => {
  const snoozed = snooze(startEscalation(policy, t0), 'u1', t0, 60);
  const step = (index: number, cycle: number) => ({ index, cycle });
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(1, 0), at(1), 'nothing_in_escalation'), false);
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(1, 0), at(1), 'repeat_cycles'), false);
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(3, 1), at(1), 'repeat_cycles'), true);
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(0, 0), at(1), 'all_steps_after_first'), false);
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(1, 0), at(1), 'all_steps_after_first'), true);
  assert.equal(isMutedBySnooze(snoozed, 'u1', step(3, 1), at(61), 'repeat_cycles'), false); // expired
  assert.equal(isMutedBySnooze(snoozed, 'u2', step(3, 1), at(1), 'repeat_cycles'), false); // somebody else
});

test('simulate returns the R2 rows: 03:12, 03:17, 03:27 and the repeat at 03:42, then what follows the last level', () => {
  const r2: Policy = {
    id: 'r2',
    version: 1,
    repeatTimes: 2,
    levels: [
      { delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] },
      { delayMin: 10, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }] },
      { delayMin: 0, targets: [{ type: 'user', userId: 'lead' }, { type: 'channel', channelId: 'tg-critical' }] },
    ],
  };
  const two: Schedule = { ...schedule, layers: [...schedule.layers.map((l) => ({ ...l, restrictions: [] })), { kind: 'secondary', rotationDays: 7, members: ['igor'], offsetDays: 0 }] };
  const start = Date.UTC(2026, 3, 8, 3, 12);
  const sim = simulate(r2, start, { repeatPauseMin: 15 }, { ...ctx, schedules: { s1: two } });
  const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);
  assert.deepEqual(sim.rows.slice(0, 4).map((r) => [clock(r.at), r.level, r.cycle]), [['03:12', 1, 0], ['03:17', 2, 0], ['03:27', 3, 0], ['03:42', 1, 1]]);
  assert.equal(sim.rows.length, 9);
  assert.deepEqual(sim.rows[0]?.recipients, [{ type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false }]);
  assert.deepEqual(sim.rows[1]?.recipients, [{ type: 'user', userId: 'igor', via: { scheduleId: 's1', layer: 'secondary' }, muted: false }]);
  assert.deepEqual(sim.rows[2]?.recipients, [{ type: 'user', userId: 'lead', via: null, muted: false }, { type: 'channel', channelId: 'tg-critical' }]);
  assert.deepEqual(sim.afterLast, { repeatTimes: 2, pauseMin: 15 });
});

test('simulate follows the schedule at the time of each step and applies critical-only hours', () => {
  const warn = simulate(policy, t0, opts, { ...ctx, severity: 'warning' });
  const crit = simulate(policy, t0, opts, ctx);
  const muted = (r: ReturnType<typeof simulate>['rows'][number] | undefined): boolean | null => {
    const p = r?.recipients[0];
    return p?.type === 'user' ? p.muted : null;
  };
  assert.equal(muted(warn.rows[1]), true); // 12:05 is inside the 12:00-13:00 critical-only window
  assert.equal(muted(crit.rows[1]), false);
  assert.equal(muted(warn.rows[4]), true); // 12:40, second cycle
  const later = simulate(policy, at(55), opts, { ...ctx, severity: 'warning' }); // reaches the schedule at 13:00
  assert.equal(muted(later.rows[1]), false);
});

test('targets resolve to explicit "nobody" results, or page every member when the owner chooses so', () => {
  const empty: Schedule = { ...schedule, layers: [] };
  const vac: Schedule = { ...schedule, vacations: [{ userId: 'p1', startsAt: 0, endsAt: at(1e6) }, { userId: 'p2', startsAt: 0, endsAt: at(1e6) }] };
  const targets = [
    { type: 'schedule', scheduleId: 'gone', layer: 'primary' },
    { type: 'schedule', scheduleId: 's1', layer: 'secondary' },
    { type: 'schedule', scheduleId: 'v', layer: 'primary' },
  ] as const;
  const c: ResolveContext = { schedules: { s1: empty, v: vac }, severity: 'critical', onNobody: 'skip' };
  assert.deepEqual(resolveTargets(targets, t0, c).recipients, [
    { type: 'nobody', scheduleId: 'gone', layer: 'primary', reason: 'unknown_schedule' },
    { type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'no_layer' },
    { type: 'nobody', scheduleId: 'v', layer: 'primary', reason: 'all_on_vacation' },
  ]);
  const all = resolveTargets([{ type: 'schedule', scheduleId: 'v', layer: 'primary' }], t0, { ...c, onNobody: 'notify_members' });
  assert.deepEqual(all.recipients, [
    { type: 'user', userId: 'p1', via: { scheduleId: 'v', layer: 'primary' }, muted: false },
    { type: 'user', userId: 'p2', via: { scheduleId: 'v', layer: 'primary' }, muted: false },
  ]);
});

test('duplicate targets collapse, and primary equal to reserve is reported', () => {
  const both: Schedule = { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: ['p1'], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: ['p1'], offsetDays: 0 }] };
  const r = resolveTargets(
    [
      { type: 'schedule', scheduleId: 's1', layer: 'primary' },
      { type: 'schedule', scheduleId: 's1', layer: 'secondary' },
      { type: 'schedule', scheduleId: 's1', layer: 'primary' },
      { type: 'user', userId: 'p1' },
      { type: 'user', userId: 'u2' },
      { type: 'user', userId: 'u2' },
      { type: 'channel', channelId: 'c' },
      { type: 'channel', channelId: 'c' },
    ],
    t0,
    { ...ctx, schedules: { s1: both } },
  );
  assert.deepEqual(r.recipients, [
    { type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false },
    { type: 'user', userId: 'u2', via: null, muted: false },
    { type: 'channel', channelId: 'c' },
  ]);
  assert.deepEqual(r.warnings, [{ code: 'primary_equals_reserve', scheduleId: 's1', userId: 'p1' }]);
});

test('a person reached by a muted route and an unmuted one is not muted', () => {
  const r = resolveTargets([{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'user', userId: 'p1' }], t0 + 5 * MINUTE, { ...ctx, severity: 'warning' });
  assert.deepEqual(r.recipients, [{ type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false }]);
});
