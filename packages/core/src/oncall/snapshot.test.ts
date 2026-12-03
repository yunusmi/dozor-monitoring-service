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
  snapshotBytes,
  snapshotText,
  validatePolicy,
  nextStep,
  onCallAt,
  pagesAllowed,
  pendingSteps,
  readSnapshot,
  restartPlan,
  simulate,
  snapshotPlan,
  snapshotPolicy,
  startEscalation,
  markResolved,
  acknowledge,
} from './index.ts';
import { zoneOffsetMs } from './time.ts';
import type { EscalationState, Policy, ResolveContext, Schedule, Target } from './index.ts';

const t0 = Date.UTC(2026, 3, 10, 12, 0);
const at = (min: number): number => t0 + min * MINUTE;
const pause = { repeatPauseMin: 20 };
const base0 = { planBase: 0 };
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
  assert.deepEqual(lookupStep(copy, 0, base0)?.targets, [{ type: 'user', userId: 'u1' }]);
  assert.equal(copy.repeatPauseMin, 20);
});

test('the delay of the last level is normalised, unknown fields are dropped', () => {
  const copy = snapshotPolicy({ ...policy, levels: [{ delayMin: 5, targets: [] }, { delayMin: 99, targets: [] }], extra: 1 } as Policy, pause);
  assert.equal(copy.levels[1]?.delayMin, 0);
  assert.deepEqual(Object.keys(copy).sort(), ['levels', 'policyId', 'repeatPauseMin', 'repeatTimes', 'version']);
});

test('lookupStep gives the wait before and after each step, and null only past the end', () => {
  const copy = snapshotPolicy(policy, pause);
  const rows = [0, 1, 2, 3, 4, 5].map((i) => lookupStep(copy, i, base0));
  assert.deepEqual(
    rows.map((r) => [r?.index, r?.cycle, r?.level, (r?.afterMs ?? 0) / MINUTE, r?.gapMs === null ? null : (r?.gapMs ?? 0) / MINUTE]),
    [[0, 0, 1, 0, 5], [1, 0, 2, 5, 10], [2, 0, 3, 10, 20], [3, 1, 1, 20, 5], [4, 1, 2, 5, 10], [5, 1, 3, 10, null]],
  );
  assert.equal(lookupStep(copy, 6, base0), null);
  assert.equal(lookupStep(copy, 600, base0), null);
  // the same times as the nominal plan
  const plan = buildPlan(policy, t0, pause);
  let due = t0;
  for (const [i, p] of plan.entries()) {
    due += i === 0 ? 0 : lookupStep(copy, i, base0)?.afterMs ?? NaN;
    assert.equal(due, p.at);
    assert.deepEqual(lookupStep(copy, i, base0)?.targets, p.targets);
  }
  // a single level that does not repeat is the last step at once
  assert.equal(lookupStep(snapshotPolicy({ ...policy, repeatTimes: 0, levels: [{ delayMin: 0, targets: [] }] }, pause), 0, base0)?.gapMs, null);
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
    assert.throws(() => lookupStep(d, 0, base0), code('invalid_policy'));
    assert.throws(() => lookupStep(d, 600, base0), code('invalid_policy'), 'also past the end');
    assert.throws(() => readSnapshot(d), code('invalid_policy'));
  }
  assert.throws(() => snapshotPolicy({ ...policy, levels: [] }, pause), code('invalid_policy', 'levels'));
  assert.throws(() => snapshotPolicy(policy, { repeatPauseMin: -1 }), code('invalid_policy', 'repeatPauseMin'));
  // stale: the incident expects another version
  assert.throws(() => lookupStep(good, 0, { planBase: 0, expect: { policyId: 'p1', version: 2 } }), code('stale_policy'));
  assert.throws(() => lookupStep(good, 600, { planBase: 0, expect: { policyId: 'other', version: 3 } }), code('stale_policy'));
  assert.ok(lookupStep(good, 0, { planBase: 0, expect: { policyId: 'p1', version: 3 } }));
  for (const i of [-1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => lookupStep(good, i, base0), code('bad_option', 'index'));
  assert.throws(() => lookupStep(good, 2, { planBase: 3 }), code('bad_state', 'planBase'));
  assert.throws(() => lookupStep(good, 2, { planBase: -1 }), code('bad_state', 'planBase'));
});

test('the largest legal copy stays under the stored bound, measured as jsonb text in UTF-8 bytes', () => {
  const id = 'x'.repeat(MAX_SNAPSHOT_ID_LENGTH);
  const targets: Target[] = Array.from({ length: MAX_TARGETS_PER_LEVEL }, () => ({ type: 'schedule', scheduleId: id, layer: 'secondary' }));
  const biggest: Policy = { id, version: Number.MAX_SAFE_INTEGER, repeatTimes: MAX_REPEAT_TIMES, levels: Array.from({ length: MAX_LEVELS }, () => ({ delayMin: 1440, targets })) };
  const copy = snapshotPolicy(biggest, { repeatPauseMin: MAX_REPEAT_PAUSE_MIN });
  // what Postgres prints for jsonb: a space after ':' and ',' (more than JSON.stringify)
  const jsonb = JSON.stringify(copy).replace(/([:,])/g, '$1 ');
  const bytes = new TextEncoder().encode(jsonb).length;
  assert.equal(snapshotBytes(copy), bytes);
  assert.equal(snapshotText(copy), jsonb);
  assert.ok(bytes > JSON.stringify(copy).length);
  assert.ok(bytes <= MAX_SNAPSHOT_JSON_BYTES, String(bytes));
  assert.ok(bytes > MAX_SNAPSHOT_JSON_BYTES / 2, 'the bound is not absurdly loose');
});

test('ids are ASCII [A-Za-z0-9_-]: no multi-byte text gets into a copy, and the editor check agrees', () => {
  const ok = ['a', 'A-z_9', '3f2b8c1e-5d4a-4b7e-9c10-0a1b2c3d4e5f', 'x'.repeat(MAX_SNAPSHOT_ID_LENGTH)];
  const notOk = ['', 'x'.repeat(MAX_SNAPSHOT_ID_LENGTH + 1), 'é', '\u{1F600}', 'a b', 'a:b', 'a,b', 'a"b', 'a\\b', '\u0000', 'ǅ'.repeat(40)];
  for (const id of ok) assert.ok(snapshotPolicy({ ...policy, id }, pause));
  const base = { userIds: new Set(['u1', 'u3']), schedules: new Map([['s1', new Set(['primary' as const])]]), channelIds: new Set(['ch1']) };
  assert.deepEqual(validatePolicy(policy, base), []);
  for (const id of notOk) {
    assert.throws(() => snapshotPolicy({ ...policy, id }, pause), code('invalid_policy', 'policyId'), id);
    assert.ok(validatePolicy({ ...policy, id }, base).some((i) => i.path === 'id' && i.code === 'bad_id'));
    const user: Policy = { ...policy, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: id }] }] };
    assert.throws(() => snapshotPolicy(user, pause), code('invalid_policy'));
    assert.deepEqual(validatePolicy(user, { ...base, userIds: new Set([id]) }), [{ path: 'levels[0].targets[0].userId', code: 'bad_id' }]);
  }
});

test('a missing planBase is never taken for 0, and a stored copy needs policyId (the id of a live policy is not a stored field)', () => {
  const copy = snapshotPolicy(policy, pause);
  for (const o of [undefined, null, {}, { planBase: undefined }, { planBase: null }, { planBase: '0' }]) {
    assert.throws(() => lookupStep(copy, 0, o as never), code('bad_state', 'planBase'));
  }
  const { policyId, ...rest } = copy;
  assert.throws(() => readSnapshot({ ...rest, id: policyId }), code('invalid_policy', 'policyId'));
  assert.throws(() => lookupStep({ ...rest, id: policyId }, 0, base0), code('invalid_policy', 'policyId'));
  assert.equal(snapshotPolicy(policy, pause).policyId, 'p1'); // the live policy has `id`
});

test('sparse arrays are refused, in levels and in targets', () => {
  const copy = snapshotPolicy(policy, pause);
  const holeyLevels: unknown[] = [copy.levels[0], copy.levels[1], copy.levels[2]];
  Reflect.deleteProperty(holeyLevels, 1);
  assert.throws(() => readSnapshot({ ...copy, levels: holeyLevels }), code('invalid_policy', 'levels.1'));
  const holeyTargets: unknown[] = [{ type: 'user', userId: 'u1' }, { type: 'user', userId: 'u1' }, { type: 'user', userId: 'u2' }];
  Reflect.deleteProperty(holeyTargets, 1);
  const lv = [{ delayMin: 0, targets: holeyTargets }];
  assert.throws(() => readSnapshot({ ...copy, levels: lv }), code('invalid_policy', 'levels.0.targets.1'));
  assert.throws(() => snapshotPolicy({ ...policy, levels: lv as never }, pause), code('invalid_policy'));
  assert.throws(() => readSnapshot({ ...copy, levels: new Array<unknown>(3) }), code('invalid_policy'));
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
  assert.equal(lookupStep(snapshotPolicy(policy, pause), 6, base0), null, 'past the end for the incident as it is');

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

// ---- simulate across zones that really change their clocks ----

const zones = ['Europe/Berlin', 'Australia/Lord_Howe', 'America/St_Johns', 'America/New_York', 'Asia/Kolkata'];
function dailySchedule(id: string, timezone: string): Schedule {
  const members = ['a', 'b', 'c'].map((m) => `${id}${m}`); // unique per schedule: one recipient per target
  return {
    id,
    timezone,
    handoffDow: 7,
    handoffTime: '02:30', // inside the gap of a spring change in most of these zones
    anchorDate: '2026-03-01',
    rules: { samePersonBothLayers: 'allow' },
    layers: [
      { kind: 'primary', rotationDays: 1, members, offsetDays: 0, restrictions: [{ type: 'critical_only', from: '22:00', to: '06:00' }] },
      { kind: 'secondary', rotationDays: 1, members, offsetDays: 1 },
    ],
    overrides: [],
    vacations: [],
  };
}

test('simulate rows give the people onCallAt gives at that instant, over a range with real changes of clocks in at least 3 of 4 zones', () => {
  const schedules = Object.fromEntries(zones.map((z, i) => [`s${i}`, dailySchedule(`s${i}`, z)]));
  const targets: Target[] = zones.flatMap((_, i): Target[] => [
    { type: 'schedule', scheduleId: `s${i}`, layer: 'primary' },
    { type: 'schedule', scheduleId: `s${i}`, layer: 'secondary' },
  ]);
  const p: Policy = { id: 'z', version: 1, repeatTimes: 5, levels: Array.from({ length: 8 }, (_, i) => ({ delayMin: i === 7 ? 0 : 811 + 13 * i, targets })) };
  const start = Date.UTC(2026, 2, 5, 3, 11); // before the changes of New York and St. John's (8 March), Berlin (29 March), Lord Howe (5 April)
  const plan = buildPlan(p, start, { repeatPauseMin: 777 });
  const end = plan[plan.length - 1]?.at ?? start;
  // the range really contains a change of clocks in at least 3 zones (offsets measured, not assumed)
  const changing = zones.filter((z) => zoneOffsetMs(start, z) !== zoneOffsetMs(end, z));
  assert.ok(changing.length >= 3, changing.join());
  for (const severity of ['warning', 'critical'] as const) {
    const ctx: ResolveContext = { schedules, severity, onNobody: 'skip' };
    const sim = simulate(p, start, { repeatPauseMin: 777 }, ctx);
    assert.equal(sim.rows.length, plan.length);
    const seen = new Set<string>();
    const muted = new Set<boolean>();
    for (const [i, row] of sim.rows.entries()) {
      const step = plan[i];
      assert.ok(step);
      assert.equal(row.at, step.at);
      // independent route: one onCallAt per target and instant (a range of one), not the lookup that simulate shares over the plan
      const expected = step.targets.map((t) => {
        assert.equal(t.type, 'schedule');
        if (t.type !== 'schedule') throw new Error('unreachable');
        const s = schedules[t.scheduleId] as Schedule;
        const who = onCallAt(s, step.at, t.layer);
        assert.notEqual(who.userId, null);
        return { type: 'user', userId: who.userId, via: { scheduleId: t.scheduleId, layer: t.layer }, muted: !pagesAllowed(who, severity) };
      });
      assert.deepEqual(row.recipients, expected, `row ${i}`);
      assert.deepEqual(row.warnings, []);
      seen.add(JSON.stringify(row.recipients));
      for (const r of row.recipients) if (r.type === 'user') muted.add(r.muted);
    }
    assert.ok(seen.size > 10, 'the rows differ: the people really change');
    if (severity === 'warning') assert.deepEqual([...muted].sort(), [false, true], 'restrictions are met on both sides');
  }
});

test('validatePolicy turns what the copy refuses (a sparse in-memory array) into an issue at the field, never a throw', () => {
  const targets: Target[] = [];
  targets[1] = { type: 'user', userId: 'u1' };
  const sparse: Policy = { id: 'p', version: 1, repeatTimes: 0, levels: [{ delayMin: 0, targets }] };
  const ctx = { userIds: new Set(['u1']), channelIds: new Set<string>(), schedules: new Map() };
  const issues = validatePolicy(sparse, ctx);
  assert.ok(issues.some((i) => i.code === 'invalid_policy' && i.path.startsWith('levels')), JSON.stringify(issues));
});
