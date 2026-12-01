import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MINUTE, acknowledge, buildPlan, isSnoozed, nextStep, pendingSteps, resolveTargets, simulate, snooze, startEscalation } from './index.ts';
import type { EscalationState, Policy, Schedule } from './index.ts';

const t0 = Date.UTC(2026, 3, 10, 12, 0);
const at = (min: number): number => t0 + min * MINUTE;
const opts = { repeatPauseMin: 20 };

const policy: Policy = {
  id: 'p1',
  repeatTimes: 1,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: 'u1' }] },
    { delayMin: 10, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'channel', channelId: 'ch1' }] },
    { delayMin: 15, targets: [{ type: 'user', userId: 'u3' }] },
  ],
};

const schedule: Schedule = {
  id: 's1',
  timezone: 'UTC',
  handoffDow: 1,
  handoffTime: '00:00',
  anchorDate: '2026-04-06',
  layers: [
    { kind: 'primary', rotationDays: 7, members: ['p1', 'p2'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '12:00', to: '13:00' }] },
  ],
  overrides: [],
  vacations: [],
};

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
  const slower = buildPlan(policy, t0, { repeatPauseMin: 60 });
  assert.equal((slower[3]?.at ?? 0) - t0, 75 * MINUTE);
  assert.equal(buildPlan({ ...policy, repeatTimes: 0 }, t0, opts).length, 3);
  assert.equal(buildPlan({ ...policy, repeatTimes: 2 }, t0, opts).length, 9);
  assert.deepEqual(buildPlan({ ...policy, levels: [] }, t0, opts), []);
});

test('the repeat pause is required and must be a sane number', () => {
  assert.throws(() => buildPlan(policy, t0, { repeatPauseMin: -1 }), RangeError);
  assert.throws(() => buildPlan(policy, t0, { repeatPauseMin: Number.NaN }), RangeError);
  assert.equal(buildPlan(policy, t0, { repeatPauseMin: 0 })[3]?.at, at(15)); // a zero pause is a decision, not an error
});

test('nextStep waits, sends one step at a time, stores escalated from the second step on, and ends', () => {
  let state: EscalationState = startEscalation(t0);
  assert.deepEqual(nextStep(policy, state, t0 - 1, opts), { kind: 'wait', at: t0 });

  const first = nextStep(policy, state, t0, opts);
  assert.equal(first.kind, 'send');
  if (first.kind !== 'send') return;
  assert.equal(first.step.level, 1);
  assert.equal(first.state.escalated, false);
  assert.equal(first.state.sentCount, 1);
  assert.equal(first.escalateAt, at(5));
  state = first.state;

  assert.deepEqual(nextStep(policy, state, at(4), opts), { kind: 'wait', at: at(5) });
  const second = nextStep(policy, state, at(5), opts);
  assert.equal(second.kind, 'send');
  if (second.kind !== 'send') return;
  assert.equal(second.step.level, 2);
  assert.equal(second.state.escalated, true); // part of the decision: persisted before sending
  assert.equal(second.escalateAt, at(15));
  state = second.state;

  // a worker that was down for an hour catches up one step per call, in order
  const late = nextStep(policy, state, at(60), opts);
  assert.equal(late.kind === 'send' && late.step.level, 3);
  if (late.kind !== 'send') return;
  state = late.state;
  const all: number[] = [];
  for (let guard = 0; guard < 10; guard++) {
    const n = nextStep(policy, state, at(60), opts);
    if (n.kind !== 'send') break;
    all.push(n.step.index);
    state = n.state;
  }
  assert.deepEqual(all, [3, 4, 5]);
  assert.deepEqual(nextStep(policy, state, at(600), opts), { kind: 'done' });
});

test('the last step has no next escalate_at', () => {
  const state: EscalationState = { ...startEscalation(t0), sentCount: 6, escalated: true };
  const single = { ...policy, repeatTimes: 0 };
  const last = nextStep(single, { ...startEscalation(t0), sentCount: 2 }, at(15), opts);
  assert.equal(last.kind === 'send' && last.escalateAt, null);
  assert.deepEqual(nextStep(policy, state, at(60), opts), { kind: 'done' });
});

test('a repeated first level counts as an escalation too', () => {
  const state: EscalationState = { ...startEscalation(t0), sentCount: 3 };
  const r = nextStep(policy, state, at(35), opts);
  assert.equal(r.kind === 'send' && r.step.cycle, 1);
  assert.equal(r.kind === 'send' && r.state.escalated, true);
});

test('ack cancels every future step, at any level, and is idempotent', () => {
  const state = startEscalation(t0);
  assert.equal(pendingSteps(policy, state, opts).length, 6);
  const mid: EscalationState = { ...state, sentCount: 2 };
  assert.equal(pendingSteps(policy, mid, opts).length, 4);
  const acked = acknowledge(mid, at(7));
  assert.equal(acked.acked, true);
  assert.equal(acked.ackedAt, at(7));
  assert.deepEqual(pendingSteps(policy, acked, opts), []);
  assert.deepEqual(nextStep(policy, acked, at(500), opts), { kind: 'cancelled' });
  assert.equal(acknowledge(acked, at(9)).ackedAt, at(7));
  assert.equal(state.acked, false); // the input is not mutated
});

test('snooze mutes repeats for one person for N minutes but never touches the escalation', () => {
  const state = startEscalation(t0);
  const snoozed = snooze(state, 'u1', t0, 30);
  assert.equal(isSnoozed(snoozed, 'u1', at(29)), true);
  assert.equal(isSnoozed(snoozed, 'u1', at(30)), false);
  assert.equal(isSnoozed(snoozed, 'u2', at(1)), false);
  assert.deepEqual(pendingSteps(policy, snoozed, opts), pendingSteps(policy, state, opts));
  assert.deepEqual(nextStep(policy, snoozed, at(5), opts).kind, 'send');
  assert.equal(snoozed.acked, false);
  assert.equal(snooze(state, 'u1', t0, 0), state);
  assert.equal(snooze(state, 'u1', t0, Number.NaN), state);
});

test('simulate returns the rows of R2: time, level and resolved people, plus what happens after the last level', () => {
  const sim = simulate(policy, t0, opts, { schedules: { s1: schedule }, severity: 'critical' });
  assert.equal(sim.rows.length, 6);
  assert.deepEqual(sim.rows.map((r) => [r.level, r.offsetMin]), [[1, 0], [2, 5], [3, 15], [1, 35], [2, 40], [3, 50]]);
  assert.deepEqual(sim.rows[0]?.recipients, [{ type: 'user', userId: 'u1', via: null, muted: false }]);
  assert.deepEqual(sim.rows[1]?.recipients, [
    { type: 'user', userId: 'p1', via: { scheduleId: 's1', layer: 'primary' }, muted: false },
    { type: 'channel', channelId: 'ch1' },
  ]);
  assert.deepEqual(sim.afterLast, { repeatTimes: 1, pauseMin: 20 });
});

test('simulate follows the schedule at the time of each step and applies critical-only hours', () => {
  const warn = simulate(policy, t0, opts, { schedules: { s1: schedule }, severity: 'warning' });
  const crit = simulate(policy, t0, opts, { schedules: { s1: schedule }, severity: 'critical' });
  const muted = (r: ReturnType<typeof simulate>['rows'][number] | undefined): boolean | null => {
    const p = r?.recipients[0];
    return p?.type === 'user' ? p.muted : null;
  };
  // 12:05 is inside the 12:00-13:00 critical-only window of the schedule
  assert.equal(muted(warn.rows[1]), true);
  assert.equal(muted(crit.rows[1]), false);
  assert.equal(muted(warn.rows[4]), true); // 12:40, second cycle
  // a run that starts at 12:55 reaches the schedule at 13:00, where the window is over
  const later = simulate(policy, at(55), opts, { schedules: { s1: schedule }, severity: 'warning' });
  assert.equal(muted(later.rows[1]), false);
});

test('targets resolve to explicit "nobody" results instead of silently disappearing', () => {
  const empty: Schedule = { ...schedule, layers: [] };
  const vac: Schedule = { ...schedule, vacations: [{ userId: 'p1', startsAt: 0, endsAt: at(1e6) }, { userId: 'p2', startsAt: 0, endsAt: at(1e6) }] };
  const targets = [{ type: 'schedule', scheduleId: 'gone', layer: 'primary' }, { type: 'schedule', scheduleId: 's1', layer: 'secondary' }, { type: 'schedule', scheduleId: 'v', layer: 'primary' }] as const;
  const r = resolveTargets(targets, t0, { schedules: { s1: empty, v: vac }, severity: 'critical' });
  assert.deepEqual(r, [
    { type: 'nobody', scheduleId: 'gone', layer: 'primary', reason: 'unknown_schedule' },
    { type: 'nobody', scheduleId: 's1', layer: 'secondary', reason: 'no_layer' },
    { type: 'nobody', scheduleId: 'v', layer: 'primary', reason: 'all_on_vacation' },
  ]);
});
