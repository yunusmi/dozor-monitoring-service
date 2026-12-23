import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY,
  DEFAULT_REPEAT_PAUSE_MIN,
  MAX_ADMINS,
  MAX_DELAY_MIN,
  MAX_LEVELS,
  MAX_MEMBERS,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPEAT_TIMES,
  MAX_SNOOZE_MIN,
  MAX_TARGETS_PER_LEVEL,
  MINUTE,
  OnCallError,
  acknowledge,
  adminsInstead,
  applyStepPatch,
  buildPlan,
  isMutedBySnooze,
  isPlannable,
  isSnoozed,
  markResolved,
  nextStep,
  pendingSteps,
  policyWarnings,
  resolveTargets,
  simulate,
  snooze,
  startEscalation,
  stateProblem,
} from './index.ts';
import type { EscalationState, Policy, ResolveContext, Schedule, ScheduleRules } from './index.ts';

const t0 = Date.UTC(2026, 3, 10, 12, 0); // a Friday, 12:00 UTC
const at = (min: number): number => t0 + min * MINUTE;
const opts = { repeatPauseMin: 20, onPolicyChange: 'report' } as const;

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

const RULES: ScheduleRules = { samePersonBothLayers: 'allow' };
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
  for (const repeatPauseMin of [-1, Number.NaN, Infinity, 1e300, 2.5, MAX_REPEAT_PAUSE_MIN + 1]) {
    assert.throws(() => buildPlan(policy, t0, { repeatPauseMin }), OnCallError);
    assert.throws(() => nextStep(policy, startEscalation(policy, t0), t0, { ...opts, repeatPauseMin }), OnCallError);
    assert.throws(() => pendingSteps(policy, startEscalation(policy, t0), { ...opts, repeatPauseMin }), OnCallError);
  }
  assert.equal(buildPlan(policy, t0, { repeatPauseMin: MAX_REPEAT_PAUSE_MIN }).length, 6);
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
  assert.equal(applyStepPatch(applied, n.patch), null); // a second worker with the same decision loses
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
        return Reflect.get(target, key, receiver) as unknown;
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
  for (const minutes of [0, -5, 0.5, Number.NaN, Infinity, 1e300, MAX_SNOOZE_MIN + 1]) assert.throws(() => snooze(state, 'u1', t0, minutes), OnCallError);
  assert.equal(isSnoozed(snooze(state, 'u1', t0, MAX_SNOOZE_MIN), 'u1', at(MAX_SNOOZE_MIN) - 1), true);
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
    { type: 'user', userId: 'p1', via: { scheduleId: 'v', layer: 'primary' }, muted: false, fallback: { to: 'members', reason: 'all_on_vacation' } },
    { type: 'user', userId: 'p2', via: { scheduleId: 'v', layer: 'primary' }, muted: false, fallback: { to: 'members', reason: 'all_on_vacation' } },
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

const restart = { repeatPauseMin: 20, onPolicyChange: 'restart' } as const;

test('an edited policy never stops the escalation of a caller that only has the live policy: the plan restarts at once', () => {
  const mid = sent(sent(startEscalation(policy, t0), t0).state, at(5)).state; // two of six steps are sent
  const edited: Policy = { id: 'p1', version: 2, repeatTimes: 0, levels: [{ delayMin: 7, targets: [{ type: 'user', userId: 'new' }] }, { delayMin: 0, targets: [{ type: 'user', userId: 'boss' }] }] };
  const r = nextStep(edited, mid, at(6), restart);
  assert.equal(r.kind, 'send');
  if (r.kind !== 'send') return;
  assert.deepEqual([r.step.index, r.step.cycle, r.step.level], [2, 0, 1]); // the index goes on, the levels start again
  assert.deepEqual(r.step.targets, edited.levels[0]?.targets);
  assert.deepEqual(r.patch.expect, { sentCount: 2, acked: false, resolved: false });
  assert.deepEqual(r.patch.set, { sentCount: 3, lastSentAt: at(6), escalated: true, escalateAt: at(13), policyId: 'p1', policyVersion: 2, planBase: 2, finished: false });
  assert.deepEqual(applyStepPatch(mid, r.patch), r.state);
  // the new plan runs to its own end and restarts no more
  assert.deepEqual(nextStep(edited, r.state, at(12), restart), { kind: 'wait', at: at(13) });
  const last = nextStep(edited, r.state, at(13), restart);
  assert.equal(last.kind, 'send');
  if (last.kind !== 'send') return;
  assert.deepEqual([last.step.index, last.step.level, last.patch.set.escalateAt, last.patch.set.planBase], [3, 2, null, 2]);
  assert.deepEqual(nextStep(edited, last.state, at(500), restart), { kind: 'done' });
  assert.deepEqual(pendingSteps(edited, r.state, restart).map((p) => [p.index, p.level, p.at]), [[3, 2, at(13)]]);
  assert.deepEqual(pendingSteps(edited, mid, restart).map((p) => [p.index, p.level, p.at]), [[2, 1, at(5)], [3, 2, at(12)]]);
});

test('a restart also covers another policy, a shorter one and a change before the first step; ack and resolve still win', () => {
  const mid = { ...startEscalation(policy, t0), sentCount: 5, lastSentAt: at(40), escalated: true };
  const short: Policy = { id: 'other', version: 1, repeatTimes: 0, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: 'u' }] }] };
  const r = nextStep(short, mid, at(41), restart);
  assert.equal(r.kind === 'send' && r.patch.set.policyId, 'other');
  assert.equal(r.kind === 'send' && r.patch.set.escalateAt, null);
  const first = nextStep({ ...policy, version: 9 }, startEscalation(policy, t0), t0, restart);
  assert.equal(first.kind === 'send' && first.step.index, 0);
  assert.equal(first.kind === 'send' && first.patch.set.escalated, false);
  assert.deepEqual(nextStep({ ...policy, version: 9 }, startEscalation(policy, t0), t0 - 1, restart), { kind: 'wait', at: t0 });
  assert.equal(nextStep(short, acknowledge(mid, at(41)), at(42), restart).kind, 'cancelled');
  assert.equal(nextStep(short, markResolved(mid, at(41)), at(42), restart).kind, 'cancelled');
  assert.deepEqual(nextStep({ ...short, levels: [] }, mid, at(42), restart), { kind: 'invalid_policy' });
  // the same policy is not restarted
  assert.equal(nextStep(policy, { ...mid, sentCount: 1, lastSentAt: t0 }, at(4), restart).kind, 'wait');
});

test('a restarted step is one compare-and-set against another worker that still has the old policy', () => {
  const state = sent(startEscalation(policy, t0), t0).state;
  const oldWorker = nextStep(policy, state, at(5), restart);
  const newWorker = nextStep({ ...policy, version: 2 }, state, at(5), restart);
  assert.ok(oldWorker.kind === 'send' && newWorker.kind === 'send');
  const applied = applyStepPatch(state, newWorker.patch);
  assert.ok(applied);
  assert.equal(applyStepPatch(applied, oldWorker.patch), null);
  assert.deepEqual([applied.policyVersion, applied.planBase, applied.sentCount], [2, 1, 2]);
});

test('"report" refuses a changed policy in pendingSteps too', () => {
  assert.throws(() => pendingSteps({ ...policy, version: 2 }, startEscalation(policy, t0), opts), { name: 'OnCallError', code: 'stale_policy' });
});

test('a contradictory state is an explicit answer, not a burst of pages or silence', () => {
  const s = startEscalation(policy, t0);
  const cases: [Partial<EscalationState>, string][] = [
    [{ sentCount: 1, lastSentAt: null }, 'lastSentAt'], // the due time is unknown
    [{ sentCount: 0, lastSentAt: t0 }, 'lastSentAt'],
    [{ sentCount: 1, lastSentAt: Number.NaN }, 'lastSentAt'],
    [{ sentCount: -1 }, 'sentCount'],
    [{ sentCount: 1.5, lastSentAt: t0 }, 'sentCount'],
    [{ sentCount: 1e300, lastSentAt: t0 }, 'sentCount'],
    [{ planBase: 1 }, 'planBase'],
    [{ planBase: -1 }, 'planBase'],
    [{ startedAt: Number.NaN }, 'startedAt'],
  ];
  for (const [over, field] of cases) {
    const bad = { ...s, ...over };
    assert.equal(stateProblem(bad), field);
    for (const o of [opts, restart]) {
      assert.deepEqual(nextStep(policy, bad, at(500), o), { kind: 'invalid_state', field });
      assert.throws(() => pendingSteps(policy, bad, o), { name: 'OnCallError', code: 'bad_state', field });
    }
  }
  for (const key of ['acked', 'resolved', 'escalated', 'lastSentAt', 'planBase'] as const) {
    const bad = { ...s };
    Reflect.deleteProperty(bad, key);
    assert.deepEqual(nextStep(policy, bad, at(500), opts), { kind: 'invalid_state', field: key });
  }
  assert.equal(stateProblem(s), null);
  assert.equal(stateProblem({ ...s, sentCount: 3, planBase: 3, lastSentAt: t0 }), null);
});

test('policy numbers are bounded at run time exactly as in validation', () => {
  const level = (delayMin: number): Policy => ({ ...policy, levels: [{ delayMin, targets: [] }, { delayMin: 0, targets: [] }] });
  const last = (delayMin: number): Policy => ({ ...policy, levels: [{ delayMin, targets: [] }] });
  assert.deepEqual([0, 1, MAX_DELAY_MIN, MAX_DELAY_MIN + 1, 1.5].map((d) => isPlannable(level(d))), [false, true, true, false, false]);
  assert.deepEqual([-1, 0, MAX_DELAY_MIN, MAX_DELAY_MIN + 1].map((d) => isPlannable(last(d))), [false, true, true, false]);
  assert.deepEqual([-1, 0, MAX_REPEAT_TIMES, MAX_REPEAT_TIMES + 1].map((repeatTimes) => isPlannable({ ...policy, repeatTimes })), [false, true, true, false]);
  assert.equal(isPlannable({ ...policy, version: 0.5 }), false);
  assert.equal(isPlannable({ ...policy, id: '' }), false);
  const broken = { ...policy };
  Reflect.deleteProperty(broken, 'levels');
  assert.equal(isPlannable(broken), false);
  const noTargets = { ...(policy.levels[0] ?? { delayMin: 1, targets: [] }) };
  Reflect.deleteProperty(noTargets, 'targets');
  assert.equal(isPlannable({ ...policy, levels: [noTargets] }), false);
});

test('a malformed stored snooze mutes nobody, and names of object members are not snoozes', () => {
  const s = { ...startEscalation(policy, t0), snoozedUntil: { u: Infinity, v: Number.NaN, w: at(5) + 0.5 } };
  for (const u of ['u', 'v', 'w', 'constructor', '__proto__', 'toString']) assert.equal(isSnoozed(s, u, t0), false, u);
  assert.equal(isSnoozed(snooze(s, 'u', t0, 5), 'u', at(4)), true);
  for (const u of ['constructor', '__proto__']) assert.equal(isSnoozed(snooze(s, u, t0, 5), u, at(4)), true, u);
});

test('N5: notify_members never ends in an empty list: whoever cannot be paged is an explicit nobody with the reason', () => {
  const notify: ResolveContext = { ...ctx, onNobody: 'notify_members' };
  const target = [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] as const;
  const variants: [Schedule, string][] = [
    [{ ...schedule, layers: [] }, 'no_layer'],
    [{ ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: [], offsetDays: 0 }] }, 'invalid_layer'],
    [{ ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: [''], offsetDays: 0 }] }, 'invalid_layer'],
    [{ ...schedule, timezone: 'Mars/Base', layers: [] }, 'invalid_schedule'],
  ];
  for (const [s, reason] of variants) {
    assert.deepEqual(resolveTargets(target, t0, { ...notify, schedules: { s1: s } }).recipients, [{ type: 'nobody', scheduleId: 's1', layer: 'primary', reason }]);
  }
  assert.deepEqual(resolveTargets(target, t0, { ...notify, schedules: {} }).recipients, [{ type: 'nobody', scheduleId: 's1', layer: 'primary', reason: 'unknown_schedule' }]);
  // an invalid schedule still knows its members
  const broken = resolveTargets(target, t0, { ...notify, schedules: { s1: { ...schedule, timezone: 'Mars/Base' } } });
  assert.deepEqual(broken.recipients.map((r) => (r.type === 'user' ? r.userId : r.type)), ['p1', 'p2']);
  for (const onNobody of ['skip', 'notify_members'] as const) {
    assert.deepEqual(resolveTargets([], t0, { ...ctx, onNobody }).recipients, [{ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' }]);
    // a plan with an empty level still gives every step a recipient entry
    const sim = simulate({ ...policy, levels: [{ delayMin: 0, targets: [] }] }, t0, opts, { ...ctx, onNobody });
    assert.ok(sim.rows.every((r) => r.recipients.length > 0));
  }
});

test('a malformed target is an explicit nobody and does not cost the others their page', () => {
  const unknown = { type: 'user', userId: 'x' } as const;
  const odd = { ...unknown };
  Reflect.set(odd, 'type', 'group');
  const layerless = { type: 'schedule', scheduleId: 's1', layer: 'primary' } as const;
  const noLayer = { ...layerless };
  Reflect.set(noLayer, 'layer', 'third');
  const r = resolveTargets([odd, noLayer, { type: 'user', userId: '' }, { type: 'channel', channelId: '' }, { type: 'schedule', scheduleId: '', layer: 'primary' }, { type: 'user', userId: 'u1' }], t0, ctx);
  const nobody = { type: 'nobody', scheduleId: null, layer: null, reason: 'invalid_target' };
  assert.deepEqual(r.recipients, [nobody, nobody, nobody, nobody, nobody, { type: 'user', userId: 'u1', via: null, muted: false }]);
  assert.deepEqual(resolveTargets([{ type: 'schedule', scheduleId: 'constructor', layer: 'primary' }], t0, ctx).recipients, [{ type: 'nobody', scheduleId: 'constructor', layer: 'primary', reason: 'unknown_schedule' }]);
});

test('notify_members pages at most the members two full layers may have, and says when it cut the list', () => {
  const members = Array.from({ length: 2 * MAX_MEMBERS + 1 }, (_, i) => `m${i}`);
  const run = (n: number) => resolveTargets([{ type: 'schedule', scheduleId: 's1', layer: 'primary' }], t0, { ...ctx, onNobody: 'notify_members', schedules: { s1: { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: members.slice(0, n), offsetDays: 0 }] } } });
  const cut = run(2 * MAX_MEMBERS + 1);
  assert.equal(cut.recipients.length, 2 * MAX_MEMBERS);
  assert.deepEqual(cut.warnings, [{ code: 'members_truncated', scheduleId: 's1' }]);
  assert.equal(run(2 * MAX_MEMBERS).recipients.length, 2 * MAX_MEMBERS);
  assert.deepEqual(run(2 * MAX_MEMBERS).warnings, []);
});

// ---- Q-40: nobody on call -> the company admins

const adminsCtx: ResolveContext = { ...ctx, onNobody: 'notify_admins', admins: ['boss', 'cto'] };
const toAdmins = (userId: string, scheduleId: string, layer: 'primary' | 'secondary', reason: string) => ({ type: 'user', userId, via: { scheduleId, layer }, muted: false, fallback: { to: 'admins', reason } });

test('Q-40: notify_admins pages the company admins where nobody is on call, with the reason, and only there', () => {
  const empty: Schedule = { ...schedule, layers: [] };
  const vac: Schedule = { ...schedule, vacations: [{ userId: 'p1', startsAt: 0, endsAt: at(1e6) }, { userId: 'p2', startsAt: 0, endsAt: at(1e6) }] };
  const c: ResolveContext = { ...adminsCtx, schedules: { s1: schedule, e: empty, v: vac } };
  const r = resolveTargets(
    [
      { type: 'schedule', scheduleId: 's1', layer: 'primary' },
      { type: 'schedule', scheduleId: 'v', layer: 'primary' },
      { type: 'schedule', scheduleId: 'e', layer: 'secondary' },
      { type: 'channel', channelId: 'c' },
    ],
    t0,
    c,
  );
  // the on-call person of s1 is paged as usual; the admins once, for the first schedule without anybody (duplicates collapse)
  assert.deepEqual(r.recipients, [
    { type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false },
    toAdmins('boss', 'v', 'primary', 'all_on_vacation'),
    toAdmins('cto', 'v', 'primary', 'all_on_vacation'),
    { type: 'channel', channelId: 'c' },
  ]);
  assert.deepEqual(r.warnings, []);
  // the same targets under 'skip' keep the explicit nobody entries
  assert.deepEqual(
    resolveTargets([{ type: 'schedule', scheduleId: 'v', layer: 'primary' }], t0, { ...c, onNobody: 'skip' }).recipients,
    [{ type: 'nobody', scheduleId: 'v', layer: 'primary', reason: 'all_on_vacation' }],
  );
  // a schedule that is gone has nobody on call either
  assert.deepEqual(resolveTargets([{ type: 'schedule', scheduleId: 'gone', layer: 'secondary' }], t0, c).recipients, [
    toAdmins('boss', 'gone', 'secondary', 'unknown_schedule'),
    toAdmins('cto', 'gone', 'secondary', 'unknown_schedule'),
  ]);
});

test('Q-40: notify_admins without admins leaves the explicit nobody; a missing list is a caller bug; bad and repeated ids are skipped', () => {
  const target = [{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }] as const;
  const nobody = { type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'no_layer' };
  assert.deepEqual(resolveTargets(target, t0, { ...adminsCtx, admins: [] }).recipients, [nobody]);
  assert.deepEqual(resolveTargets(target, t0, { ...adminsCtx, admins: ['', ''] }).recipients, [nobody]);
  const odd: unknown[] = ['boss', '', 7, null, 'boss', 'cto'];
  assert.deepEqual(
    resolveTargets(target, t0, { ...adminsCtx, admins: odd as string[] }).recipients.map((x) => (x.type === 'user' ? x.userId : x.type)),
    ['boss', 'cto'],
  );
  const withoutAdmins: ResolveContext = { schedules: adminsCtx.schedules, severity: adminsCtx.severity, onNobody: 'notify_admins' };
  for (const broken of [withoutAdmins, { ...adminsCtx, admins: 'boss' as unknown as string[] }, { ...adminsCtx, admins: null as unknown as string[] }]) {
    assert.throws(() => resolveTargets(target, t0, broken), { name: 'OnCallError', code: 'bad_option', field: 'admins' });
    assert.throws(() => simulate(policy, t0, opts, broken), { name: 'OnCallError', code: 'bad_option', field: 'admins' });
    assert.throws(() => policyWarnings(policy, t0, broken), { name: 'OnCallError', code: 'bad_option', field: 'admins' });
  }
  // the other modes do not need the list
  assert.doesNotThrow(() => resolveTargets(target, t0, { ...withoutAdmins, onNobody: 'notify_members' }));
});

test('Q-40: at most MAX_ADMINS admins are paged, and the cut is reported once per resolution', () => {
  const many = Array.from({ length: MAX_ADMINS + 5 }, (_, i) => `a${i}`);
  const targets = [
    { type: 'schedule', scheduleId: 's1', layer: 'secondary' },
    { type: 'schedule', scheduleId: 'gone', layer: 'primary' },
  ] as const;
  const cut = resolveTargets(targets, t0, { ...adminsCtx, admins: many });
  assert.equal(cut.recipients.length, MAX_ADMINS);
  assert.deepEqual(cut.warnings, [{ code: 'admins_truncated' }]);
  const exact = resolveTargets(targets, t0, { ...adminsCtx, admins: many.slice(0, MAX_ADMINS) });
  assert.equal(exact.recipients.length, MAX_ADMINS);
  assert.deepEqual(exact.warnings, []);
  assert.equal(MAX_ADMINS, 2 * MAX_MEMBERS);
});

test('Q-40 adminsInstead: the admins with the all_on_vacation fallback, distinct valid ids in order, nobody without them', () => {
  const fallback = { to: 'admins', reason: 'all_on_vacation' } as const;
  const odd: unknown[] = ['boss', '', 7, null, 'boss', 'cto'];
  assert.deepEqual(adminsInstead(odd as string[]), {
    recipients: [
      { type: 'user', userId: 'boss', via: null, muted: false, fallback },
      { type: 'user', userId: 'cto', via: null, muted: false, fallback },
    ],
    warnings: [],
  });
  const nobody = { recipients: [{ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' }], warnings: [] };
  assert.deepEqual(adminsInstead([]), nobody);
  assert.deepEqual(adminsInstead(['', '']), nobody);
  // the same people, in the same order, as resolveTargets pages for a schedule with nobody on call
  const viaCore = resolveTargets([{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }], t0, { ...adminsCtx, admins: ['boss', 'cto', 'boss'] });
  assert.deepEqual(
    adminsInstead(['boss', 'cto', 'boss']).recipients.map((r) => (r.type === 'user' ? r.userId : r.type)),
    viaCore.recipients.map((r) => (r.type === 'user' ? r.userId : r.type)),
  );
});

test('Q-40 adminsInstead: at most `max` (MAX_ADMINS by default), the cut reported only past it; a bad max or list is a caller bug', () => {
  const many = Array.from({ length: MAX_ADMINS + 5 }, (_, i) => `a${i}`);
  const cut = adminsInstead(many);
  assert.equal(cut.recipients.length, MAX_ADMINS);
  assert.deepEqual(cut.warnings, [{ code: 'admins_truncated' }]);
  const exact = adminsInstead(many.slice(0, MAX_ADMINS));
  assert.equal(exact.recipients.length, MAX_ADMINS);
  assert.deepEqual(exact.warnings, []);
  // repeated ids are not people: two distinct ids within max 2 are no cut, a third is
  assert.deepEqual(adminsInstead(['a', 'a', 'b', 'b'], 2).warnings, []);
  const one = adminsInstead(['a', 'a', 'b'], 1);
  assert.deepEqual(one.recipients.map((r) => (r.type === 'user' ? r.userId : r.type)), ['a']);
  assert.deepEqual(one.warnings, [{ code: 'admins_truncated' }]);
  assert.equal(adminsInstead(many, MAX_ADMINS).recipients.length, MAX_ADMINS);
  for (const max of [0, -1, MAX_ADMINS + 1, Number.NaN, 1.5, Number.POSITIVE_INFINITY, '3' as unknown as number]) {
    assert.throws(() => adminsInstead(['a'], max), { name: 'OnCallError', code: 'bad_option', field: 'max' });
  }
  for (const admins of [null, undefined, 'boss', { 0: 'boss' }]) {
    assert.throws(() => adminsInstead(admins as unknown as string[]), { name: 'OnCallError', code: 'bad_option', field: 'admins' });
  }
});

test('Q-40: a direct route to an admin is shown over the fallback, unless a restriction mutes it', () => {
  const noReserve = [{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }] as const;
  const p1 = [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] as const;
  const c: ResolveContext = { ...adminsCtx, admins: ['p1'] };
  const direct = { type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false };
  // fallback first, then the direct route: the direct one is shown
  assert.deepEqual(resolveTargets([...noReserve, ...p1], t0 - MINUTE, c).recipients, [direct]);
  // direct first, then the fallback: still the direct one
  assert.deepEqual(resolveTargets([...p1, ...noReserve], t0 - MINUTE, c).recipients, [direct]);
  // 12:05 a warning is muted on the primary layer (critical-only window): the person is paged through the fallback, either order
  const warn: ResolveContext = { ...c, severity: 'warning' };
  const viaFallback = toAdmins('p1', 's1', 'secondary', 'no_layer');
  assert.deepEqual(resolveTargets([...p1, ...noReserve], at(5), warn).recipients, [viaFallback]);
  assert.deepEqual(resolveTargets([...noReserve, ...p1], at(5), warn).recipients, [viaFallback]);
  // a direct unmuted user target beats a fallback as well
  assert.deepEqual(resolveTargets([...noReserve, { type: 'user', userId: 'p1' }], at(5), warn).recipients, [{ type: 'user', userId: 'p1', via: null, muted: false }]);
});

test('Q-40: simulate shows the admins on the rows where nobody is on call', () => {
  const reserveless: Schedule = { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: ['ann'], offsetDays: 0 }] };
  const c: ResolveContext = { ...adminsCtx, schedules: { s1: reserveless } };
  const sim = simulate(twoLevels, t0, opts, c);
  assert.equal(sim.rows.length, 6);
  for (const row of sim.rows) {
    if (row.level === 1) assert.deepEqual(row.recipients, [{ type: 'user', userId: 'ann', via: { scheduleId: 's1', layer: 'primary' }, muted: false }]);
    if (row.level === 2) assert.deepEqual(row.recipients, [{ type: 'user', userId: 'lead', via: null, muted: false }]);
    if (row.level === 3) assert.deepEqual(row.recipients, [toAdmins('boss', 's1', 'secondary', 'no_layer'), toAdmins('cto', 's1', 'secondary', 'no_layer')]);
  }
  // the same simulation under 'skip' shows the explicit nobody on those rows
  const skipped = simulate(twoLevels, t0, opts, { ...c, onNobody: 'skip' });
  assert.deepEqual(skipped.rows.filter((r) => r.level === 3).map((r) => r.recipients), [
    [{ type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'no_layer' }],
    [{ type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'no_layer' }],
  ]);
  // the admins are not "primary equals reserve": only real on-call assignments count
  assert.deepEqual(simulate(twoLevels, t0, opts, { ...c, admins: ['ann'] }).warnings, []);
});

test('Q-19: the default pause of a new policy is 15 minutes, inside the allowed range', () => {
  assert.equal(DEFAULT_REPEAT_PAUSE_MIN, 15);
  assert.ok(DEFAULT_REPEAT_PAUSE_MIN >= 0 && DEFAULT_REPEAT_PAUSE_MIN <= MAX_REPEAT_PAUSE_MIN);
  assert.equal(buildPlan({ ...policy, repeatTimes: 1 }, t0, { repeatPauseMin: DEFAULT_REPEAT_PAUSE_MIN })[3]?.at, at(5 + 10 + 15));
});

const twoLevels: Policy = {
  id: 'r2',
  version: 1,
  repeatTimes: 1,
  levels: [
    { delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] },
    { delayMin: 10, targets: [{ type: 'user', userId: 'lead' }] },
    { delayMin: 0, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'secondary' }] },
  ],
};

test('I11: primary equal to reserve is found across the levels of a policy (the R2 layout), with the levels', () => {
  const same: Schedule = { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: ['ann'], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: ['ann'], offsetDays: 0 }] };
  const c: ResolveContext = { ...ctx, schedules: { s1: same } };
  const warning = (cycle: number) => ({ code: 'primary_equals_reserve', scheduleId: 's1', userId: 'ann', cycle, levels: [1, 3] });
  const sim = simulate(twoLevels, t0, opts, c);
  assert.deepEqual(sim.warnings, [warning(0), warning(1)]);
  assert.ok(sim.rows.every((r) => r.warnings.length === 0)); // no single level shows it
  assert.deepEqual(policyWarnings(twoLevels, t0, c), [warning(0)]);
  const different: Schedule = { ...same, layers: same.layers.map((l, i) => ({ ...l, members: [`m${i}`] })) };
  assert.deepEqual(simulate(twoLevels, t0, opts, { ...c, schedules: { s1: different } }).warnings, []);
  assert.deepEqual(policyWarnings(twoLevels, t0, { ...c, schedules: { s1: different } }), []);
  assert.deepEqual(policyWarnings({ ...twoLevels, levels: [] }, t0, c), []);
  // reached twice through one layer, or through two schedules, is not "primary equals reserve"
  const twice: Policy = { ...twoLevels, levels: twoLevels.levels.map((l) => ({ ...l, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] })) };
  assert.deepEqual(policyWarnings(twice, t0, c), []);
  const split: Policy = { ...twoLevels, levels: [{ delayMin: 5, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }] }, { delayMin: 0, targets: [{ type: 'schedule', scheduleId: 's2', layer: 'secondary' }] }] };
  assert.deepEqual(policyWarnings(split, t0, { ...c, schedules: { s1: same, s2: { ...same, id: 's2' } } }), []);
});

test('I11: the simulation takes each level at its own time, the fixed check takes all levels at one moment', () => {
  // the reserve hands over at 12:10: at 12:00 the reserve is "bob", at 12:15 it is "ann", who is the primary all day
  const s: Schedule = {
    ...schedule,
    handoffTime: '12:10',
    layers: [{ kind: 'primary', rotationDays: 7, members: ['ann'], offsetDays: 0 }, { kind: 'secondary', rotationDays: 1, members: ['ann', 'bob', 'ann', 'bob'], offsetDays: 0 }],
  };
  const c: ResolveContext = { ...ctx, schedules: { s1: s } };
  const once: Policy = { ...twoLevels, repeatTimes: 0 };
  assert.deepEqual(policyWarnings(once, t0, c), []);
  assert.deepEqual(simulate(once, t0, opts, c).warnings, [{ code: 'primary_equals_reserve', scheduleId: 's1', userId: 'ann', cycle: 0, levels: [1, 3] }]);
  assert.deepEqual(simulate(once, t0 - DAY, opts, c).warnings, []);
});

test('I11: where the schedule forbids it, the reserve level is an explicit nobody at that moment instead of a second page', () => {
  const same: Schedule = { ...schedule, rules: { ...RULES, samePersonBothLayers: 'forbid' }, layers: [{ kind: 'primary', rotationDays: 7, members: ['ann'], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: ['ann'], offsetDays: 0 }] };
  const sim = simulate(twoLevels, t0, opts, { ...ctx, schedules: { s1: same } });
  assert.deepEqual(sim.rows[2]?.recipients, [{ type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'same_as_primary' }]);
  assert.deepEqual(sim.warnings, []);
  const all = simulate(twoLevels, t0, opts, { ...ctx, onNobody: 'notify_members', schedules: { s1: same } });
  assert.deepEqual(all.rows[2]?.recipients, [{ type: 'user', userId: 'ann', via: { scheduleId: 's1', layer: 'secondary' }, muted: false, fallback: { to: 'members', reason: 'same_as_primary' } }]);
});

test('the largest policy that is allowed can be planned', () => {
  const target = { type: 'user', userId: 'u' } as const;
  const levels = Array.from({ length: MAX_LEVELS }, () => ({ delayMin: 1, targets: Array.from({ length: MAX_TARGETS_PER_LEVEL }, () => target) }));
  const big: Policy = { id: 'big', version: 1, repeatTimes: MAX_REPEAT_TIMES, levels };
  assert.equal(isPlannable(big), true);
  assert.equal(buildPlan(big, t0, opts).length, MAX_LEVELS * (MAX_REPEAT_TIMES + 1));
  assert.equal(isPlannable({ ...big, levels: levels.map((l) => ({ ...l, targets: [...l.targets, target] })) }), false);
});

test('a person whose every route is muted stays muted; duplicates and warnings of one schedule appear once', () => {
  const s2: Schedule = { ...schedule, id: 's2' };
  const c: ResolveContext = { schedules: { s1: schedule, s2 }, severity: 'warning', onNobody: 'skip' };
  const s = (scheduleId: string, layer: 'primary' | 'secondary' = 'primary') => ({ type: 'schedule', scheduleId, layer }) as const;
  assert.deepEqual(resolveTargets([s('s1'), s('s2')], at(5), c).recipients, [{ type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: true }]);
  assert.equal(resolveTargets([s('s1', 'secondary'), s('s1', 'secondary'), s('gone'), s('gone')], at(5), c).recipients.length, 2);
  const flawed: Schedule = { ...schedule, vacations: [{ userId: 'p2', startsAt: 5, endsAt: 5 }] };
  const r = resolveTargets([s('s1'), s('s1', 'secondary')], at(5), { ...c, schedules: { s1: flawed } });
  assert.deepEqual(r.warnings, [{ code: 'ignored_entries', scheduleId: 's1', paths: ['vacations[0]'] }]);
});

test('the shortest snooze is a minute, and rows of the simulation carry minutes from the start', () => {
  const s = snooze(startEscalation(policy, t0), 'u1', t0, 1);
  assert.deepEqual([isSnoozed(s, 'u1', at(1) - 1), isSnoozed(s, 'u1', at(1))], [true, false]);
  assert.deepEqual(simulate(policy, t0, opts, ctx).rows.map((r) => r.offsetMin), [0, 5, 15, 35, 40, 50]);
});

test('a policy that cannot be planned has no warnings even when its levels collide', () => {
  const same: Schedule = { ...schedule, layers: [{ kind: 'primary', rotationDays: 7, members: ['ann'], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: ['ann'], offsetDays: 0 }] };
  const c: ResolveContext = { ...ctx, schedules: { s1: same } };
  assert.equal(policyWarnings(twoLevels, t0, c).length, 1);
  assert.deepEqual(policyWarnings({ ...twoLevels, repeatTimes: -1 }, t0, c), []);
});

test('a finished plan stays finished when the policy is edited, unless the caller explicitly asks to start again', () => {
  let state = startEscalation(policy, t0);
  let now = t0;
  for (let n = nextStep(policy, state, now, restart); n.kind === 'send' || n.kind === 'wait'; n = nextStep(policy, state, now, restart)) {
    if (n.kind === 'wait') {
      now = n.at;
      continue;
    }
    const applied = applyStepPatch(state, n.patch);
    assert.ok(applied);
    assert.deepEqual(applied, n.state);
    assert.equal(applied.finished, applied.sentCount === 6); // together with the last step, not before it
    assert.equal(n.patch.set.escalateAt === null, n.patch.set.finished);
    state = applied;
  }
  assert.deepEqual([state.sentCount, state.finished], [6, true]);
  const edited: Policy = { ...policy, version: 2 };
  for (const p of [policy, edited, { ...policy, id: 'other' }, { ...edited, levels: [] }]) {
    for (const o of [opts, restart]) {
      assert.deepEqual(nextStep(p, state, at(600), o), { kind: 'done' });
      assert.deepEqual(pendingSteps(p, state, o), []);
    }
  }
  const explicit = { repeatPauseMin: 20, onPolicyChange: 'restart_finished' } as const;
  assert.deepEqual(nextStep(policy, state, at(600), explicit), { kind: 'done' }); // the same policy has nothing new to say
  assert.deepEqual(pendingSteps(policy, state, explicit), []);
  const cut = { ...state, sentCount: 2 }; // finished with steps left, of an unchanged policy: a contradiction, never a silent done
  assert.deepEqual(nextStep(policy, cut, at(600), explicit), { kind: 'invalid_state', field: 'finished' });
  assert.throws(() => pendingSteps(policy, cut, explicit), { code: 'bad_state', field: 'finished' });
  const again = nextStep(edited, state, at(600), explicit);
  assert.equal(again.kind, 'send');
  if (again.kind !== 'send') return;
  assert.deepEqual([again.step.index, again.step.level, again.state.planBase, again.state.finished], [6, 1, 6, false]);
  assert.equal(pendingSteps(edited, state, explicit).length, 6);
  assert.equal(nextStep(edited, again.state, at(601), explicit).kind, 'wait');
  // an unfinished plan restarts under both
  const mid = sent(startEscalation(policy, t0), t0).state;
  assert.equal(mid.finished, false);
  for (const o of [restart, explicit]) assert.equal(nextStep(edited, mid, at(1), o).kind, 'send');
  assert.equal(nextStep(edited, acknowledge(state, at(600)), at(601), explicit).kind, 'cancelled');
});

test('the finished flag of a stored state is checked: missing, or set before anything was sent', () => {
  const s = startEscalation(policy, t0);
  assert.equal(stateProblem({ ...s, finished: true }), 'finished');
  const missing = { ...s };
  Reflect.deleteProperty(missing, 'finished');
  assert.deepEqual(nextStep(policy, missing, at(5), opts), { kind: 'invalid_state', field: 'finished' });
});
