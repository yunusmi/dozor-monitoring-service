import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RULE_STEPS, isQuiet, nextOffsetChange, offsetMs, planPersonalDelivery, quietHoursEnd, validateUserRule } from './index.ts';
import type { PersonalInput, PersonalPlan, QuietHours, RuleLimits, ShiftAndQuietPolicy, UserContact, UserRule } from './index.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (s: string): number => Date.parse(s);
const GARBAGE: readonly unknown[] = [null, undefined, Number.NaN, 7, 'x', '', true, [], {}, [null], Number.POSITIVE_INFINITY];

describe('quietHoursEnd is the real end of isQuiet', () => {
  const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  // zone, time around which the clocks change (UTC)
  const transitions: ReadonlyArray<readonly [string, string]> = [
    ['Europe/Berlin', '2026-03-29T01:00Z'], ['Europe/Berlin', '2026-10-25T01:00Z'],
    ['America/Havana', '2026-03-08T05:00Z'], ['America/Havana', '2026-11-01T05:00Z'], // at midnight
    ['Australia/Lord_Howe', '2026-10-03T15:30Z'], ['Australia/Lord_Howe', '2026-04-04T15:00Z'], // half an hour
    ['Antarctica/Troll', '2026-03-29T01:00Z'], ['Antarctica/Troll', '2026-10-25T01:00Z'], // two hours
    ['Pacific/Apia', '2011-12-30T10:00Z'], // a whole day is skipped
    ['Pacific/Kwajalein', '1993-08-21T12:00Z'], // the same, the other kind of zone
    ['Africa/Casablanca', '2026-02-15T02:00Z'],
    ['Asia/Kathmandu', '2026-06-01T00:00Z'], // no change, offset 5:45
  ];
  /** End by definition: walks minute by minute (backwards over the range, once per window). */
  function ends(from: number, to: number, w: QuietHours, zone: string): Map<number, number> {
    const out = new Map<number, number>();
    let next = Number.NaN;
    for (let t = to; t >= from; t -= MIN) {
      if (!isQuiet(t, w, zone)) next = t;
      else if (!Number.isNaN(next)) out.set(t, next);
    }
    return out;
  }
  for (const [zone, at] of transitions) {
    it(`${zone} ${at}: every minute around the change, windows ending around it`, () => {
      const change = iso(at);
      const wall = new Date(change + offsetMs(change - 1, zone));
      const m = wall.getUTCHours() * 60 + wall.getUTCMinutes();
      const day = (x: number): string => hhmm(((x % 1440) + 1440) % 1440);
      const windows: QuietHours[] = [
        { from: '22:00', to: '08:00' },
        { from: day(m - 180), to: day(m - 30) },
        { from: day(m - 180), to: day(m) },
        { from: day(m - 180), to: day(m + 30) },
        { from: day(m + 1), to: day(m) }, // almost the whole day
      ];
      let checked = 0;
      for (const w of windows) {
        const expected = ends(change - 3 * HOUR, change + 31 * HOUR, w, zone);
        for (let t = change - 3 * HOUR; t <= change + 3 * HOUR; t += MIN) {
          const end = quietHoursEnd(t, w, zone);
          assert.equal(end, expected.get(t) ?? null, `${zone} ${JSON.stringify(w)} ${new Date(t).toISOString()}`);
          if (end !== null) checked++;
          // inside the minute the end is the same
          if (end !== null && t % (7 * MIN) === 0) assert.equal(quietHoursEnd(t + 31_417, w, zone), end);
        }
      }
      assert.ok(checked > 400, String(checked));
    });
  }
  it('is null outside quiet hours, for an invalid window and at the end of time', () => {
    const q = { from: '22:00', to: '08:00' };
    assert.equal(quietHoursEnd(iso('2026-06-01T12:00Z'), q, 'UTC'), null);
    assert.equal(quietHoursEnd(iso('2026-06-01T08:00Z'), q, 'UTC'), null);
    assert.equal(quietHoursEnd(iso('2026-06-01T07:59:59.999Z'), q, 'UTC'), iso('2026-06-01T08:00Z'));
    assert.equal(quietHoursEnd(8.64e15 - 2 * HOUR, q, 'UTC'), null);
    for (const v of GARBAGE) {
      assert.equal(isQuiet(0, v as QuietHours, 'UTC'), false);
      assert.equal(quietHoursEnd(0, v as QuietHours, 'UTC'), null);
    }
    assert.throws(() => isQuiet(0, q, 'Nope/Zone'), RangeError);
    assert.throws(() => quietHoursEnd(0, q, 'Nope/Zone'), RangeError);
  });
  it('the start is inside, the end outside, to the millisecond', () => {
    for (const w of [{ from: '13:00', to: '14:00' }, { from: '22:00', to: '08:00' }]) {
      const at = (time: string) => iso(`2026-06-01T${time}Z`);
      assert.deepEqual([at(w.from) - 1, at(w.from), at(w.to) - 1, at(w.to)].map((t) => isQuiet(t, w, 'UTC')), [false, true, true, false]);
    }
  });
  it('nextOffsetChange finds the exact instant', () => {
    const change = iso('2026-03-29T01:00Z');
    const find = (from: number, to: number) => nextOffsetChange(from, to, 'Europe/Berlin');
    assert.equal(find(change - 5 * HOUR - 123, change + HOUR), change);
    assert.equal(find(change - 1, change + 1), change);
    assert.equal(find(change - 1, change), change);
    assert.equal(find(change - 5 * HOUR, change - 1), null);
    assert.equal(find(change, change + 24 * HOUR), null);
    assert.equal(find(change, change), null);
  });
});

const contacts: UserContact[] = [
  { type: 'push', value: 'tok', verifiedAtMs: 1 },
  { type: 'telegram', value: '@a', verifiedAtMs: 1 },
  { type: 'email', value: 'a@b.io', verifiedAtMs: 1 },
];
const steps = [{ channel: 'push', delayS: 0 }, { channel: 'telegram', delayS: 60 }, { channel: 'email', delayS: 300 }] as const;
const quiet = { from: '22:00', to: '08:00' };
const rule = (o: object = {}): UserRule => ({ severity: 'warning', steps, quietHours: null, onlyOnShift: false, ...o });
const limits: RuleLimits = { maxDelayS: 3600, maxSteps: 10 };
const policy: ShiftAndQuietPolicy = { onlyOnShiftMutesCritical: true, onlyOnShiftMutesDirectlyNamed: true, quietHoursAction: 'postpone', postponedSteps: 'spread' };
const AT = iso('2026-06-01T23:30Z');
const base: PersonalInput = { rules: [rule()], severity: 'warning', atMs: AT, timeZone: 'UTC', onShift: true, directlyNamed: false, contacts, policy, limits };
/** Any field may be garbage. */
const plan = (o: object): PersonalPlan => planPersonalDelivery({ ...base, ...o });
const brief = (p: PersonalPlan): ReadonlyArray<readonly [string, number | null]> => p.steps.map((s) => [s.channel, s.sendAtMs === null ? null : s.sendAtMs - AT]);
const ALL = [['push', 0], ['telegram', MIN], ['email', 5 * MIN]] as const;
const codes = (p: PersonalPlan): string[] => p.problems.map((x) => x.code);

describe('N3: bad data does not stop an alert', () => {
  it('only the bad step is left out, for critical and for warning', () => {
    for (const severity of ['critical', 'warning'] as const) {
      for (const badStep of [...GARBAGE, { channel: 'sms', delayS: 0 }, { channel: 'push' }, { channel: 'push', delayS: -1 }, { channel: 'push', delayS: Number.NaN }, { channel: 'push', delayS: '0' }, { channel: 'push', delayS: 3601 }]) {
        const p = plan({ severity, rules: [rule({ severity, steps: [steps[0], badStep, steps[1], steps[2]] })] });
        const label = `${severity} ${JSON.stringify(badStep)}`;
        assert.equal(p.status, 'deliver', label);
        assert.deepEqual(brief(p), ALL, label);
        assert.ok(p.ruleErrors.length >= 1, label);
        assert.deepEqual(p.skipped.map((s) => [s.index, s.reason]), [[1, 'invalid_step']], label);
      }
    }
  });
  it('what was skipped is listed in the order of the steps', () => {
    const p = plan({ contacts: contacts.slice(1), rules: [rule({ steps: [steps[0], null, steps[1], steps[0], null] })] });
    assert.deepEqual(p.skipped.map((s) => [s.index, s.reason]), [[0, 'no_contact'], [1, 'invalid_step'], [3, 'no_contact'], [4, 'invalid_step']]);
  });
  it('T-369: a planned step keeps its position in the rule when earlier steps are left out', () => {
    assert.deepEqual(plan({}).steps.map((s) => [s.index, s.channel]), [[0, 'push'], [1, 'telegram'], [2, 'email']]);
    const p = plan({ contacts: contacts.slice(1), rules: [rule({ steps: [steps[0], null, steps[1], steps[2]] })] });
    assert.deepEqual(p.steps.map((s) => [s.index, s.channel]), [[2, 'telegram'], [3, 'email']]);
    // postponed (spread) steps keep it too
    const quietPlan = plan({ rules: [rule({ quietHours: quiet })] });
    assert.ok(quietPlan.steps.every((s) => s.postponed));
    assert.deepEqual(quietPlan.steps.map((s) => s.index), [0, 1, 2]);
  });
  it('every error of a step is reported, also when the step is wrong twice', () => {
    const p = plan({ rules: [rule({ steps: [{ channel: 'sms', delayS: -1 }, steps[0], { channel: 'email', delayS: 4000 }] })] });
    assert.deepEqual(p.ruleErrors, [{ code: 'rule.step.invalid_delay', index: 0 }, { code: 'rule.step.unknown_channel', index: 0 }, { code: 'rule.step.delay_too_large', index: 2 }]);
    assert.deepEqual(p.skipped, [{ index: 0, channel: null, reason: 'invalid_step' }, { index: 2, channel: 'email', reason: 'invalid_step' }]);
  });
  it('bad quiet hours are ignored and reported', () => {
    for (const severity of ['critical', 'warning'] as const) {
      for (const quietHours of [7, 'x', [], {}, true, '', { from: '22:00' }, { from: '9:00', to: '08:00' }, { from: 22, to: 8 }, { from: '10:00', to: '10:00' }, { from: '22:00:30', to: '08:00' }]) {
        const p = plan({ severity, rules: [rule({ severity, quietHours })] });
        assert.deepEqual(brief(p), ALL, JSON.stringify(quietHours));
        assert.ok(p.ruleErrors.some((e) => e.code.startsWith('rule.quiet_hours.')), JSON.stringify(quietHours));
      }
    }
    for (const quietHours of [null, undefined]) assert.deepEqual(plan({ rules: [rule({ quietHours })] }).ruleErrors, []);
  });
  it('a rule without one valid step is explicit', () => {
    for (const s of [...GARBAGE, [{ channel: 'sms', delayS: 0 }]]) {
      const p = plan({ severity: 'critical', rules: [rule({ severity: 'critical', steps: s })] });
      assert.equal(p.status, 'invalid_rule', JSON.stringify(s));
      assert.ok(p.ruleErrors.length >= 1);
    }
  });
  it('the rules, contacts and other rows may be garbage', () => {
    for (const v of GARBAGE) {
      assert.equal(plan({ rules: v }).status, 'no_rule');
      assert.equal(plan({ contacts: v }).status, 'nothing_to_send');
      assert.deepEqual(brief(plan({ rules: [v, rule()] })), ALL);
      assert.deepEqual(brief(plan({ contacts: [v, ...contacts, { type: 'push', value: v === 'x' ? '' : v, verifiedAtMs: 1 }] })), ALL);
      assert.equal(plan({ contacts: [v, { type: 'push', value: v === 'x' ? '' : v, verifiedAtMs: 1 }] }).status, 'nothing_to_send');
    }
    const extra = plan({ contacts: [{ type: 'push', value: '', verifiedAtMs: 1 }, ...contacts, { type: 'push', value: 5, verifiedAtMs: 1 }] });
    assert.deepEqual(extra.steps[0]?.contacts.map((c) => c.value), ['tok']);
  });
  it('a second rule of the severity is reported; the first one with a valid step is used', () => {
    const broken = rule({ steps: [] });
    const other = rule({ steps: [steps[0]] });
    assert.deepEqual(brief(plan({ rules: [broken, other] })), [['push', 0]]);
    assert.deepEqual(codes(plan({ rules: [broken, other] })), ['plan.duplicate_rules']);
    assert.deepEqual(brief(plan({ rules: [other, rule()] })), [['push', 0]]);
    assert.equal(plan({ rules: [broken, broken] }).status, 'invalid_rule');
    assert.deepEqual(codes(plan({ rules: [rule(), rule({ severity: 'critical' })] })), []);
  });
  it('an unknown time of the event: every valid step is sent at once', () => {
    for (const severity of ['critical', 'warning'] as const) {
      for (const atMs of GARBAGE) {
        const p = plan({ severity, atMs: atMs === 7 ? Number.NaN : atMs, rules: [rule({ severity, quietHours: quiet })] });
        assert.deepEqual(brief(p), [['push', null], ['telegram', null], ['email', null]], String(atMs));
        assert.deepEqual(codes(p), ['plan.invalid_instant']);
      }
    }
  });
  it('limits that cannot be used do not cut the rule and are reported; saving is refused', () => {
    for (const v of [...GARBAGE, -1, 1.5, 0, MAX_RULE_STEPS + 1]) {
      const l = { maxDelayS: 3600, maxSteps: v };
      if (v !== 7) {
        assert.deepEqual(validateUserRule(rule(), l as RuleLimits), [{ code: 'rule.limits.invalid' }], String(v));
        assert.deepEqual(brief(plan({ limits: l, severity: 'critical', rules: [rule({ severity: 'critical' })] })), ALL, String(v));
      }
      const d = { maxDelayS: v, maxSteps: 10 };
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) continue;
      assert.deepEqual(validateUserRule(rule(), d as RuleLimits), [{ code: 'rule.limits.invalid' }], String(v));
      assert.deepEqual(brief(plan({ limits: d })), ALL, String(v));
    }
    assert.deepEqual(validateUserRule(rule(), null as unknown as RuleLimits), [{ code: 'rule.limits.invalid' }]);
    assert.deepEqual(validateUserRule(rule(), { maxDelayS: 300, maxSteps: 3 }), []);
    assert.deepEqual(validateUserRule(rule(), { maxDelayS: 300, maxSteps: 2 }), [{ code: 'rule.steps.too_many' }]);
    assert.deepEqual(validateUserRule(rule(), { maxDelayS: 300, maxSteps: MAX_RULE_STEPS }), []);
    assert.deepEqual(validateUserRule(rule({ steps: [steps[0]] }), { maxDelayS: 0, maxSteps: 1 }), []);
  });
  it('too many steps: refused on save, all up to the hard bound are delivered, the rest is not read', () => {
    assert.equal(MAX_RULE_STEPS, 100);
    const many = (n: number) => Array.from({ length: n }, () => steps[0]);
    const p = plan({ severity: 'critical', rules: [rule({ severity: 'critical', steps: many(30) })] });
    assert.equal(p.steps.length, 30);
    assert.deepEqual(p.ruleErrors, [{ code: 'rule.steps.too_many' }]);
    const huge = plan({ rules: [rule({ steps: [...many(MAX_RULE_STEPS), ...Array.from({ length: 5000 }, () => null)] })] });
    assert.equal(huge.steps.length, MAX_RULE_STEPS);
    assert.deepEqual(huge.ruleErrors, [{ code: 'rule.steps.too_many' }]);
    assert.ok(validateUserRule(rule({ steps: Array.from({ length: 5000 }, () => null) }), limits).length <= MAX_RULE_STEPS + 1);
    const noLimits = { limits: null, rules: [rule({ steps: many(MAX_RULE_STEPS + 1) })] };
    assert.deepEqual(plan(noLimits).ruleErrors, [{ code: 'rule.limits.invalid' }, { code: 'rule.steps.too_many' }]);
  });
  it('strict on save: every field of the rule', () => {
    const errors = (o: object) => validateUserRule(rule(o), limits).map((e) => e.code);
    assert.deepEqual(errors({}), []);
    assert.deepEqual(errors({ quietHours: quiet, onlyOnShift: true, severity: 'critical' }), []);
    for (const v of GARBAGE) {
      assert.deepEqual(errors({ severity: v }), ['rule.severity.unknown']);
      if (v !== true) assert.deepEqual(errors({ onlyOnShift: v }), ['rule.only_on_shift.invalid']);
      if (!Array.isArray(v)) assert.deepEqual(errors({ steps: v }), ['rule.steps.malformed']);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) assert.deepEqual(validateUserRule(v as UserRule, limits), [{ code: 'rule.malformed' }]);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) assert.deepEqual(errors({ steps: [v] }), ['rule.step.malformed']);
      if (v !== null && v !== undefined && JSON.stringify(v) !== '{}') assert.deepEqual(errors({ quietHours: v }), ['rule.quiet_hours.malformed']);
    }
    assert.deepEqual(validateUserRule(rule({ quietHours: {} }), limits), [{ code: 'rule.quiet_hours.invalid_time', field: 'from' }, { code: 'rule.quiet_hours.invalid_time', field: 'to' }]);
  });
  it('a mute needs an explicit true and an explicit "off shift"', () => {
    const r = [rule({ severity: 'critical', onlyOnShift: true })];
    const muted = (o: object) => plan({ severity: 'critical', rules: r, onShift: false, ...o }).status === 'not_on_shift';
    assert.equal(muted({}), true);
    for (const v of [null, undefined, 0, '', 'false', Number.NaN]) {
      assert.equal(muted({ onShift: v }), false, String(v));
      assert.equal(muted({ directlyNamed: v, policy: { ...policy, onlyOnShiftMutesDirectlyNamed: false } }), false, String(v));
      assert.equal(muted({ policy: { ...policy, onlyOnShiftMutesCritical: v } }), false, String(v));
      assert.equal(muted({ directlyNamed: true, policy: { ...policy, onlyOnShiftMutesDirectlyNamed: v } }), false, String(v));
      assert.equal(muted({ rules: [rule({ severity: 'critical', onlyOnShift: v })] }), false, String(v));
      assert.deepEqual(codes(plan({ onShift: v })), ['plan.invalid_shift_state']);
      assert.deepEqual(codes(plan({ directlyNamed: v })), ['plan.invalid_shift_state']);
      assert.deepEqual(codes(plan({ policy: { ...policy, onlyOnShiftMutesCritical: v } })), ['plan.invalid_policy']);
      assert.deepEqual(codes(plan({ policy: { ...policy, onlyOnShiftMutesDirectlyNamed: v } })), ['plan.invalid_policy']);
    }
    assert.equal(muted({ policy: null }), false);
    assert.deepEqual(brief(plan({ policy: null })), ALL);
  });
  it('an unknown quietHoursAction is reported and silences nothing', () => {
    for (const v of [null, undefined, 'DROP', 'x', 1, true]) {
      const p = plan({ rules: [rule({ quietHours: quiet })], policy: { ...policy, quietHoursAction: v } });
      assert.deepEqual(brief(p), ALL, String(v));
      assert.ok(p.steps.every((s) => !s.postponed));
      assert.deepEqual(codes(p), ['plan.invalid_policy']);
    }
    const c = plan({ severity: 'critical', rules: [rule({ severity: 'critical', quietHours: quiet })], policy: { ...policy, quietHoursAction: 'x', postponedSteps: 'x' } });
    assert.deepEqual([brief(c), codes(c)], [ALL, []]);
  });
  it('quiet hours whose end cannot be computed do not lose the step', () => {
    const at = 8.64e15 - HOUR - (8.64e15 % HOUR);
    const p = plan({ atMs: at, rules: [rule({ steps: [steps[0]], quietHours: { from: '00:01', to: '00:00' } })] });
    assert.deepEqual(p.steps.map((s) => [s.sendAtMs, s.postponed]), [[at, false]]);
    assert.deepEqual(codes(p), ['plan.quiet_end_unknown']);
  });
});

describe('Q-30: postponed steps', () => {
  const end = iso('2026-06-02T08:00Z');
  const run = (o: object, r: object = {}) => plan({ rules: [rule({ quietHours: quiet, ...r })], ...o });
  const times = (p: PersonalPlan) => p.steps.map((s) => [s.channel, (s.sendAtMs ?? 0) - end, s.postponed]);
  it('spread keeps the distances, the first step at the end of quiet hours', () => {
    assert.deepEqual(times(run({})), [['push', 0, true], ['telegram', MIN, true], ['email', 5 * MIN, true]]);
    // not sorted by delay
    const unsorted = run({}, { steps: [steps[2], steps[0]] });
    assert.deepEqual(times(unsorted), [['email', 5 * MIN, true], ['push', 0, true]]);
    // steps before quiet hours stay, the distances count from the first postponed one
    const p = run({ atMs: iso('2026-06-01T21:59:30Z') });
    assert.deepEqual(p.steps.map((s) => s.postponed), [false, true, true]);
    assert.deepEqual(times(p).slice(1), [['telegram', 0, true], ['email', 4 * MIN, true]]);
  });
  it('collapse sends all of them at the end, every channel once', () => {
    const collapse = { policy: { ...policy, postponedSteps: 'collapse' } };
    assert.deepEqual(times(run(collapse)), [['push', 0, true], ['telegram', 0, true], ['email', 0, true]]);
    const twice = run(collapse, { steps: [steps[0], steps[1], { channel: 'push', delayS: 600 }] });
    assert.deepEqual(times(twice), [['push', 0, true], ['telegram', 0, true]]);
    assert.deepEqual(twice.skipped, [{ index: 2, channel: 'push', reason: 'collapsed' }]);
    // outside quiet hours nothing is collapsed
    const open = plan({ ...collapse, atMs: iso('2026-06-01T12:00Z'), rules: [rule({ quietHours: quiet, steps: [steps[0], { channel: 'push', delayS: 60 }] })] });
    assert.equal(open.steps.length, 2);
    // different ends are different moments
    const far = plan({ ...collapse, limits: { maxDelayS: 200_000, maxSteps: 10 }, rules: [rule({ quietHours: quiet, steps: [steps[0], { channel: 'push', delayS: 86_400 }] })] });
    assert.deepEqual(times(far), [['push', 0, true], ['push', 24 * HOUR, true]]);
  });
  it('spread judges every end on its own and never lands in the next quiet window', () => {
    const l = { maxDelayS: 200_000, maxSteps: 10 };
    const two = run({ limits: l }, { steps: [steps[0], steps[1], { channel: 'push', delayS: 86_400 }, { channel: 'email', delayS: 86_460 }] });
    assert.deepEqual(times(two), [['push', 0, true], ['telegram', MIN, true], ['push', 24 * HOUR, true], ['email', 24 * HOUR + MIN, true]]);
    const tight = { from: '08:01', to: '08:00' }; // one free minute a day
    const p = run({ limits: l }, { quietHours: tight });
    assert.deepEqual(times(p), [['push', 0, true], ['telegram', 24 * HOUR, true], ['email', 24 * HOUR, true]]);
  });
  it('an unknown value spreads and is reported; with drop it does not matter', () => {
    for (const v of [null, undefined, 'x', 1]) {
      const p = run({ policy: { ...policy, postponedSteps: v } });
      assert.deepEqual(times(p), [['push', 0, true], ['telegram', MIN, true], ['email', 5 * MIN, true]]);
      assert.deepEqual(codes(p), ['plan.invalid_policy']);
      assert.deepEqual(codes(run({ policy: { ...policy, quietHoursAction: 'drop', postponedSteps: v } })), []);
    }
  });
  it('whole milliseconds', () => {
    assert.deepEqual(brief(plan({ rules: [rule({ steps: [{ channel: 'push', delayS: 0.0016 }] })] })), [['push', 2]]);
  });
});
