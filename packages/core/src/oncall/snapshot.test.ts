import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY,
  HOUR,
  MAX_LEVELS,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPEAT_TIMES,
  MAX_SNAPSHOT_ID_LENGTH,
  MAX_SNAPSHOT_JSON_BYTES,
  MAX_TARGETS_PER_LEVEL,
  MINUTE,
  OnCallError,
  applyStepPatch,
  buildPlan,
  lookupStep,
  nextStep,
  pendingSteps,
  readSnapshot,
  resolveTargets,
  restartPlan,
  simulate,
  snapshotPlan,
  snapshotPolicy,
  startEscalation,
  markResolved,
  acknowledge,
} from './index.ts';
import type { EscalationState, Policy, ResolveContext, Schedule, Target } from './index.ts';

const t0 = Date.UTC(2026, 3, 10, 12, 0);
const at = (min: number): number => t0 + min * MINUTE;
const pause = { repeatPauseMin: 20 };
const same = { repeatPauseMin: 20, onPolicyChange: 'report' } as const;

const policy: Policy = {
  id: 'p1',
  version: 3,
  repeatTimes: 1,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: 'u1' }] },
    { delayMin: 10, targets: [{ type: 'schedule', scheduleId: 's1', layer: 'primary' }, { type: 'channel', channelId: 'ch1' }] },
    { delayMin: 0, targets: [{ type: 'user', userId: 'u3' }] },
  ],
};

const code = (c: string, field?: string) => (e: unknown) => e instanceof OnCallError && e.code === c && (field === undefined || e.field === field);

test('the copy is independent of the live policy and survives a JSON round trip (Q-56 A)', () => {
  const live: Policy = structuredClone(policy);
  const copy = snapshotPolicy(live, pause);
  (live.levels[0]?.targets as Target[]).push({ type: 'user', userId: 'late' });
  (live as { version: number }).version = 9;
  assert.deepEqual(copy, snapshotPolicy(policy, pause));
  assert.deepEqual(readSnapshot(JSON.parse(JSON.stringify(copy))), copy);
  // lookups answer from the copy, whatever the live policy became
  assert.deepEqual(lookupStep(copy, 0)?.targets, [{ type: 'user', userId: 'u1' }]);
  assert.equal(copy.repeatPauseMin, 20);
});

test('the delay of the last level is normalised, unknown fields are dropped', () => {
  const copy = snapshotPolicy({ ...policy, levels: [{ delayMin: 5, targets: [] }, { delayMin: 99, targets: [] }], extra: 1 } as Policy, pause);
  assert.equal(copy.levels[1]?.delayMin, 0);
  assert.deepEqual(Object.keys(copy).sort(), ['levels', 'policyId', 'repeatPauseMin', 'repeatTimes', 'version']);
});

test('lookupStep gives the wait before and after each step, and null only past the end', () => {
  const copy = snapshotPolicy(policy, pause);
  const rows = [0, 1, 2, 3, 4, 5].map((i) => lookupStep(copy, i));
  assert.deepEqual(
    rows.map((r) => [r?.index, r?.cycle, r?.level, (r?.afterMs ?? 0) / MINUTE, r?.gapMs === null ? null : (r?.gapMs ?? 0) / MINUTE]),
    [[0, 0, 1, 0, 5], [1, 0, 2, 5, 10], [2, 0, 3, 10, 20], [3, 1, 1, 20, 5], [4, 1, 2, 5, 10], [5, 1, 3, 10, null]],
  );
  assert.equal(lookupStep(copy, 6), null);
  assert.equal(lookupStep(copy, 600), null);
  // the same times as the nominal plan
  const plan = buildPlan(policy, t0, pause);
  let due = t0;
  for (const [i, p] of plan.entries()) {
    due += i === 0 ? 0 : lookupStep(copy, i)?.afterMs ?? NaN;
    assert.equal(due, p.at);
    assert.deepEqual(lookupStep(copy, i)?.targets, p.targets);
  }
  // a single level that does not repeat is the last step at once
  assert.equal(lookupStep(snapshotPolicy({ ...policy, repeatTimes: 0, levels: [{ delayMin: 0, targets: [] }] }, pause), 0)?.gapMs, null);
});

test('a damaged, stale or misused copy is a typed error, never the end of the escalation', () => {
  const good = snapshotPolicy(policy, pause);
  const damaged: unknown[] = [
    null,
    'x',
    [],
    {},
    { ...good, levels: [] },
    { ...good, levels: 'a' },
    { ...good, levels: Array.from({ length: MAX_LEVELS + 1 }, () => good.levels[0]) },
    { ...good, version: -1 },
    { ...good, version: 1.5 },
    { ...good, policyId: '' },
    { ...good, policyId: 'x'.repeat(MAX_SNAPSHOT_ID_LENGTH + 1) },
    { ...good, repeatTimes: MAX_REPEAT_TIMES + 1 },
    { ...good, repeatPauseMin: MAX_REPEAT_PAUSE_MIN + 1 },
    { ...good, repeatPauseMin: undefined },
    { ...good, levels: [{ delayMin: 0, targets: [] }, ...good.levels] },
    { ...good, levels: [null, good.levels[2]] },
    { ...good, levels: [{ delayMin: 1, targets: 'u1' }, good.levels[2]] },
    { ...good, levels: [{ delayMin: 1, targets: Array.from({ length: MAX_TARGETS_PER_LEVEL + 1 }, () => ({ type: 'user', userId: 'u' })) }, good.levels[2]] },
    { ...good, levels: [{ delayMin: 1, targets: [{ type: 'user' }] }, good.levels[2]] },
    { ...good, levels: [{ delayMin: 1, targets: [{ type: 'schedule', scheduleId: 's', layer: 'third' }] }, good.levels[2]] },
    { ...good, levels: [{ delayMin: 1, targets: [{ type: 'phone', number: '1' }] }, good.levels[2]] },
  ];
  for (const d of damaged) {
    assert.throws(() => lookupStep(d, 0), code('invalid_policy'));
    assert.throws(() => lookupStep(d, 600), code('invalid_policy'), 'also past the end');
    assert.throws(() => readSnapshot(d), code('invalid_policy'));
  }
  assert.throws(() => snapshotPolicy({ ...policy, levels: [] }, pause), code('invalid_policy', 'levels'));
  assert.throws(() => snapshotPolicy(policy, { repeatPauseMin: -1 }), code('invalid_policy', 'repeatPauseMin'));
  // stale: the incident expects another version
  assert.throws(() => lookupStep(good, 0, { expect: { policyId: 'p1', version: 2 } }), code('stale_policy'));
  assert.throws(() => lookupStep(good, 600, { expect: { policyId: 'other', version: 3 } }), code('stale_policy'));
  assert.ok(lookupStep(good, 0, { expect: { policyId: 'p1', version: 3 } }));
  for (const i of [-1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => lookupStep(good, i), code('bad_option', 'index'));
  assert.throws(() => lookupStep(good, 2, { planBase: 3 }), code('bad_state', 'planBase'));
  assert.throws(() => lookupStep(good, 2, { planBase: -1 }), code('bad_state', 'planBase'));
});

test('the largest legal copy stays under the stored size bound', () => {
  const id = 'x'.repeat(MAX_SNAPSHOT_ID_LENGTH);
  const targets: Target[] = Array.from({ length: MAX_TARGETS_PER_LEVEL }, () => ({ type: 'schedule', scheduleId: id, layer: 'secondary' }));
  const biggest: Policy = { id, version: Number.MAX_SAFE_INTEGER, repeatTimes: MAX_REPEAT_TIMES, levels: Array.from({ length: MAX_LEVELS }, () => ({ delayMin: 1440, targets })) };
  const json = JSON.stringify(snapshotPolicy(biggest, { repeatPauseMin: MAX_REPEAT_PAUSE_MIN }));
  assert.ok(json.length < MAX_SNAPSHOT_JSON_BYTES, String(json.length));
  assert.ok(json.length > MAX_SNAPSHOT_JSON_BYTES / 4, 'the bound is not absurdly loose');
});

function runToEnd(state0: EscalationState, p: Policy, start: number): { state: EscalationState; now: number; sent: number[] } {
  let state = state0;
  let now = start;
  const sent: number[] = [];
  for (let n = nextStep(p, state, now, same); n.kind === 'send' || n.kind === 'wait'; n = nextStep(p, state, now, same)) {
    if (n.kind === 'wait') {
      now = n.at;
      continue;
    }
    const applied = applyStepPatch(state, n.patch);
    assert.ok(applied);
    state = applied;
    sent.push(n.step.index);
  }
  return { state, now, sent };
}

test('a manual restart runs the copied plan again from its first level, with indexes that go on', () => {
  const { policy: p, options } = snapshotPlan(snapshotPolicy(policy, pause));
  assert.deepEqual(options, pause);
  const first = runToEnd(startEscalation(p, t0), p, t0);
  assert.deepEqual(first.sent, [0, 1, 2, 3, 4, 5]);
  assert.equal(nextStep(p, first.state, first.now + DAY, same).kind, 'done');
  assert.equal(lookupStep(snapshotPolicy(policy, pause), 6), null, 'past the end for the incident as it is');

  const again = restartPlan(first.state);
  assert.deepEqual([again.planBase, again.finished, again.sentCount], [6, false, 6]);
  const n = nextStep(p, again, first.now + HOUR, same);
  assert.equal(n.kind, 'send');
  if (n.kind !== 'send') return;
  assert.deepEqual([n.step.index, n.step.level, n.step.cycle], [6, 1, 0]);
  // the lookup of the incident side agrees, given the stored plan base
  const copy = snapshotPolicy(policy, pause);
  assert.deepEqual(lookupStep(copy, 6, { planBase: 6 }), { index: 6, cycle: 0, level: 1, afterMs: 0, gapMs: 5 * MINUTE, targets: [{ type: 'user', userId: 'u1' }] });
  assert.equal(lookupStep(copy, 11, { planBase: 6 })?.gapMs, null);
  assert.equal(lookupStep(copy, 12, { planBase: 6 }), null);
  assert.equal(pendingSteps(p, again, same).length, 6);
  // and it ends again, and may be restarted again
  const second = runToEnd(again, p, first.now + HOUR);
  assert.deepEqual(second.sent, [6, 7, 8, 9, 10, 11]);
  assert.equal(restartPlan(second.state).planBase, 12);
});

test('only a finished plan of a live incident restarts', () => {
  const { policy: p } = snapshotPlan(snapshotPolicy(policy, pause));
  const fresh = startEscalation(p, t0);
  assert.throws(() => restartPlan(fresh), code('bad_state', 'finished'));
  const done = runToEnd(fresh, p, t0).state;
  assert.throws(() => restartPlan(markResolved(done, at(100))), code('bad_state', 'resolved'));
  assert.throws(() => restartPlan({ ...done, sentCount: -1 }), code('bad_state', 'sentCount'));
  // an acknowledged incident keeps its ack: the plan does not run, whatever the manual trigger of incidents allows
  assert.equal(nextStep(p, restartPlan(acknowledge(done, at(100))), at(200), same).kind, 'cancelled');
});

test('a plan marked finished while its own policy has steps left is invalid_state, not done', () => {
  const { policy: p } = snapshotPlan(snapshotPolicy(policy, pause));
  const torn: EscalationState = { ...startEscalation(p, t0), sentCount: 2, lastSentAt: at(5), finished: true, escalated: true };
  assert.deepEqual(nextStep(p, torn, at(600), same), { kind: 'invalid_state', field: 'finished' });
  assert.throws(() => pendingSteps(p, torn, same), code('bad_state', 'finished'));
  // an ack or a resolve still wins over a bad flag
  assert.equal(nextStep(p, acknowledge(torn, at(6)), at(600), same).kind, 'cancelled');
  assert.equal(nextStep(p, markResolved(torn, at(6)), at(600), same).kind, 'cancelled');
  // a plan base that makes the plan longer than the count says is just as wrong
  const based: EscalationState = { ...torn, sentCount: 8, planBase: 6 };
  assert.deepEqual(nextStep(p, based, at(600), same), { kind: 'invalid_state', field: 'finished' });
  // a really finished plan is done, and so is one whose policy changed (nothing to compare)
  assert.deepEqual(nextStep(p, { ...torn, sentCount: 6 }, at(600), same), { kind: 'done' });
  assert.deepEqual(nextStep({ ...p, version: 4 }, torn, at(600), { ...same, onPolicyChange: 'restart' }), { kind: 'done' });
});

// ---- simulate against resolveTargets, row by row, in several zones ----

const zones = ['Europe/Berlin', 'Australia/Lord_Howe', 'America/Sao_Paulo', 'Asia/Kolkata', 'Pacific/Apia', 'America/St_Johns'];
function dailySchedule(id: string, timezone: string): Schedule {
  return {
    id,
    timezone,
    handoffDow: 7,
    handoffTime: '02:30',
    anchorDate: '2026-03-22',
    rules: { samePersonBothLayers: 'allow' },
    layers: [
      { kind: 'primary', rotationDays: 1, members: ['a', 'b', 'c'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '22:00', to: '06:00' }] },
      { kind: 'secondary', rotationDays: 1, members: ['a', 'b', 'c'], offsetDays: 1 },
    ],
    overrides: [],
    vacations: [],
  };
}

test('simulate rows equal resolveTargets of the same row, schedule by schedule, in different zones across their changes of clocks', () => {
  const schedules = Object.fromEntries(zones.map((z, i) => [`s${i}`, dailySchedule(`s${i}`, z)]));
  const targets: Target[] = zones.flatMap((_, i): Target[] => [
    { type: 'schedule', scheduleId: `s${i}`, layer: 'primary' },
    { type: 'schedule', scheduleId: `s${i}`, layer: 'secondary' },
  ]);
  const p: Policy = { id: 'z', version: 1, repeatTimes: 5, levels: Array.from({ length: 6 }, (_, i) => ({ delayMin: i === 5 ? 0 : 331 + 7 * i, targets })) };
  const start = Date.UTC(2026, 2, 26, 3, 11);
  for (const severity of ['warning', 'critical'] as const) {
    const ctx: ResolveContext = { schedules, severity, onNobody: 'skip' };
    const sim = simulate(p, start, { repeatPauseMin: 777 }, ctx);
    const plan = buildPlan(p, start, { repeatPauseMin: 777 });
    assert.equal(sim.rows.length, plan.length);
    const seen = new Set<string>();
    for (const [i, row] of sim.rows.entries()) {
      const step = plan[i];
      assert.ok(step);
      assert.equal(row.at, step.at);
      const direct = resolveTargets(step.targets, step.at, ctx);
      assert.deepEqual({ recipients: row.recipients, warnings: row.warnings }, direct, `row ${i}`);
      // and each zone separately, as a one-target question
      for (const t of step.targets) assert.deepEqual(resolveTargets([t], step.at, ctx).recipients, resolveTargets([t], step.at, { ...ctx, schedules: { [t.type === 'schedule' ? t.scheduleId : '']: schedules[t.type === 'schedule' ? t.scheduleId : ''] as Schedule } }).recipients);
      seen.add(JSON.stringify(row.recipients));
    }
    assert.ok(seen.size > 10, 'the rows differ: the test looks at real changes of people');
  }
});
