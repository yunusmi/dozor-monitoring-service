import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY,
  HOUR,
  MAX_INSTANT,
  MAX_OFFSET_DAYS,
  MAX_RANGE_MS,
  MAX_REMINDER_LEAD_MS,
  MIN_REMINDER_LEAD_MS,
  OnCallError,
  calendarEvents,
  criticalOnlyIntervals,
  effectiveTimeline,
  finalTimeline,
  layerTimeline,
  localToUtc,
  nextShift,
  onCallAt,
  overrideTimeline,
  pagesAllowed,
  reminderForNewShift,
  remindersDue,
  sameInBothLayers,
  timeline,
} from './index.ts';
import type { Layer, Override, Schedule, ScheduleRules, Segment, Vacation } from './index.ts';

const utc = (y: number, m: number, d: number, h = 0, mi = 0): number => Date.UTC(y, m - 1, d, h, mi);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16) + 'Z';
const brief = (segs: readonly Segment[]): string[] => segs.map((g) => `${iso(g.start)}..${iso(g.end)} ${g.userId ?? '-'}`);

const RULES: ScheduleRules = { samePersonBothLayers: 'allow' };

function weekly(over: Partial<Schedule> = {}, layer: Partial<Layer> = {}): Schedule {
  return {
    id: 's1',
    timezone: 'Europe/Berlin',
    handoffDow: 1,
    handoffTime: '09:00',
    anchorDate: '2026-03-02', // a Monday
    rules: RULES,
    layers: [{ kind: 'primary', rotationDays: 7, members: ['a', 'b', 'c'], offsetDays: 0, ...layer }],
    overrides: [],
    vacations: [],
    ...over,
  };
}

function daily(timezone: string, anchorDate: string, handoffTime: string): Schedule {
  const handoffDow = new Date(`${anchorDate}T00:00:00Z`).getUTCDay() || 7;
  return weekly({ timezone, anchorDate, handoffTime, handoffDow }, { rotationDays: 1 });
}

function assertGaplessAndNonEmpty(segs: readonly Segment[], from: number, to: number): void {
  assert.ok(segs.length > 0);
  assert.equal(segs[0]?.start, from);
  assert.equal(segs[segs.length - 1]?.end, to);
  segs.forEach((g, i) => {
    assert.ok(g.end > g.start, `zero-length segment at ${i}`);
    const prev = segs[i - 1];
    if (prev) assert.equal(prev.end, g.start, `gap before segment ${i}`);
  });
}

test('weekly rotation hands off at local wall time, one hour shorter across spring DST', () => {
  const segs = layerTimeline(weekly(), 'primary', utc(2026, 3, 9), utc(2026, 4, 7));
  assert.deepEqual(brief(segs), [
    '2026-03-09T00:00Z..2026-03-09T08:00Z a', // from a shift that began Mon 2 Mar, clipped
    '2026-03-09T08:00Z..2026-03-16T08:00Z b',
    '2026-03-16T08:00Z..2026-03-23T08:00Z c',
    '2026-03-23T08:00Z..2026-03-30T07:00Z a', // clocks went forward on 29 Mar: 09:00 CEST is 07:00Z
    '2026-03-30T07:00Z..2026-04-06T07:00Z b',
    '2026-04-06T07:00Z..2026-04-07T00:00Z c',
  ]);
});

test('weekly rotation across the autumn DST change lasts an hour longer', () => {
  const segs = layerTimeline(weekly(), 'primary', utc(2026, 10, 19), utc(2026, 11, 3));
  assert.equal(iso(segs[1]?.start ?? 0), '2026-10-19T07:00Z');
  assert.equal(iso(segs[1]?.end ?? 0), '2026-10-26T08:00Z');
  assert.equal((segs[1]?.end ?? 0) - (segs[1]?.start ?? 0), 7 * DAY + HOUR);
});

test('a daily handoff in the spring gap moves to 03:30 and in the autumn overlap takes the first 02:30 (Berlin)', () => {
  const spring = layerTimeline(daily('Europe/Berlin', '2026-03-27', '02:30'), 'primary', utc(2026, 3, 28, 1, 30), utc(2026, 3, 30, 0, 30));
  assert.deepEqual(brief(spring), ['2026-03-28T01:30Z..2026-03-29T01:30Z b', '2026-03-29T01:30Z..2026-03-30T00:30Z c']);
  assert.equal((spring[0]?.end ?? 0) - (spring[0]?.start ?? 0), 24 * HOUR);
  assert.equal((spring[1]?.end ?? 0) - (spring[1]?.start ?? 0), 23 * HOUR);

  const autumn = layerTimeline(daily('Europe/Berlin', '2026-10-23', '02:30'), 'primary', utc(2026, 10, 24, 0, 30), utc(2026, 10, 26, 1, 30));
  assert.equal(autumn.length, 2);
  assert.equal(iso(autumn[1]?.start ?? 0), '2026-10-25T00:30Z');
  assert.equal((autumn[1]?.end ?? 0) - (autumn[1]?.start ?? 0), 25 * HOUR);
});

test('the same holds in America/New_York in both directions', () => {
  const spring = layerTimeline(daily('America/New_York', '2026-03-06', '02:30'), 'primary', utc(2026, 3, 7, 7, 30), utc(2026, 3, 9, 6, 30));
  assert.deepEqual(spring.map((g) => [iso(g.start), iso(g.end)]), [
    ['2026-03-07T07:30Z', '2026-03-08T07:30Z'],
    ['2026-03-08T07:30Z', '2026-03-09T06:30Z'],
  ]);
  const autumn = layerTimeline(daily('America/New_York', '2026-10-30', '01:30'), 'primary', utc(2026, 10, 31, 5, 30), utc(2026, 11, 2, 6, 30));
  assert.deepEqual(autumn.map((g) => [iso(g.start), iso(g.end)]), [
    ['2026-10-31T05:30Z', '2026-11-01T05:30Z'], // 01:30 happens twice on 1 Nov: the first one is used
    ['2026-11-01T05:30Z', '2026-11-02T06:30Z'],
  ]);
});

test('offsetDays shifts the handoff of a layer and members rotate backwards in time too', () => {
  const s = weekly({ layers: [
    { kind: 'primary', rotationDays: 7, members: ['a', 'b', 'c'], offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members: ['x', 'y'], offsetDays: 3 },
  ] });
  const sec = layerTimeline(s, 'secondary', utc(2026, 3, 5, 8), utc(2026, 3, 19, 8));
  assert.deepEqual(brief(sec), ['2026-03-05T08:00Z..2026-03-12T08:00Z x', '2026-03-12T08:00Z..2026-03-19T08:00Z y']);
  const before = layerTimeline(s, 'primary', utc(2026, 2, 24), utc(2026, 2, 25));
  assert.equal(before[0]?.userId, 'c'); // the shift before the anchor belongs to the last member
});

test('overrides beat the layer, and the override row shows only covered time', () => {
  const o: Override = { id: 'o1', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 10, 12), endsAt: utc(2026, 3, 11, 12) };
  const s = weekly({ overrides: [o] });
  assert.deepEqual(brief(finalTimeline(s, utc(2026, 3, 9, 8), utc(2026, 3, 16, 8))), [
    '2026-03-09T08:00Z..2026-03-10T12:00Z b',
    '2026-03-10T12:00Z..2026-03-11T12:00Z z',
    '2026-03-11T12:00Z..2026-03-16T08:00Z b',
  ]);
  assert.deepEqual(brief(overrideTimeline(s, utc(2026, 3, 1), utc(2026, 4, 1))), ['2026-03-10T12:00Z..2026-03-11T12:00Z z']);
  assert.deepEqual(onCallAt(s, utc(2026, 3, 10, 13)), { userId: 'z', source: 'override', criticalOnly: false });
  assert.equal(onCallAt(s, utc(2026, 3, 10, 11)).userId, 'b');
  assert.equal(onCallAt(s, utc(2026, 3, 11, 12)).userId, 'b'); // end is exclusive
});

test('vacations suspend manual and swap cover until their exclusive end', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const old: Override = { id: 'old', kind: 'manual', createdAt: 0, userId: 'x', startsAt: t(0), endsAt: t(8) };
  const s = weekly({ overrides: [old, { ...old, id: 'new', kind: 'swap', createdAt: 1, userId: 'y' }], vacations: [
    { userId: 'x', startsAt: t(3), endsAt: t(5) },
    { userId: 'y', startsAt: t(2), endsAt: t(6) },
  ] });
  assert.deepEqual(finalTimeline(s, t(0), t(8)).map((r) => [r.userId, r.start]), [
    ['y', t(0)], ['x', t(2)], ['b', t(3)], ['x', t(5)], ['y', t(6)],
  ]);
});

test('overlapping overrides: the later creation wins, whatever the span', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const mk = (id: string, userId: string, a: number, b: number, createdAt: number): Override => ({ id, kind: 'manual', userId, startsAt: t(a), endsAt: t(b), createdAt });
  const overrides = [mk('o1', 'p', 0, 12, 1), mk('o2', 'q', 6, 9, 2), mk('o3', 'r', 6, 18, 3), mk('o4', 'w', 18, 20, 4), mk('o5', 'v', 18, 20, 4)];
  const s = weekly({ overrides });
  assert.deepEqual(brief(overrideTimeline(s, t(0), t(24))), [
    '2026-03-10T00:00Z..2026-03-10T06:00Z p',
    '2026-03-10T06:00Z..2026-03-10T18:00Z r', // o3 was created last
    '2026-03-10T18:00Z..2026-03-10T20:00Z v', // same creation instant: the greater id wins
  ]);
  assert.deepEqual(overrideTimeline(weekly({ overrides: [...overrides].reverse() }), t(0), t(24)), overrideTimeline(s, t(0), t(24))); // the input order does not matter
});

test('Q-44: the newer decision wins regardless of its kind, also against a wider or narrower one', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  for (const [oldKind, newKind] of [['swap', 'manual'], ['manual', 'swap'], ['swap', 'swap'], ['manual', 'manual']] as const) {
    const older: Override = { id: 'z-older', kind: oldKind, userId: 'o', startsAt: t(0), endsAt: t(24), createdAt: 1 };
    const newer: Override = { id: 'a-newer', kind: newKind, userId: 'n', startsAt: t(8), endsAt: t(9), createdAt: 2 };
    for (const overrides of [[older, newer], [newer, older]]) {
      assert.deepEqual(brief(overrideTimeline(weekly({ overrides }), t(0), t(24))), [
        '2026-03-10T00:00Z..2026-03-10T08:00Z o',
        '2026-03-10T08:00Z..2026-03-10T09:00Z n',
        '2026-03-10T09:00Z..2026-03-11T00:00Z o',
      ]);
    }
    const wide: Override = { ...newer, startsAt: t(0), endsAt: t(24) };
    const narrow: Override = { ...older, startsAt: t(8), endsAt: t(9) };
    assert.deepEqual(brief(overrideTimeline(weekly({ overrides: [wide, narrow] }), t(0), t(24))), ['2026-03-10T00:00Z..2026-03-11T00:00Z n']);
  }
});

test('Q-44: ties in createdAt are resolved the same way for every input order, also with a swap and with equal ids', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const mk = (id: string, kind: Override['kind'], userId: string): Override => ({ id, kind, userId, startsAt: t(0), endsAt: t(1), createdAt: 7 });
  const winner = (...overrides: Override[]): string | null | undefined => overrideTimeline(weekly({ overrides }), t(0), t(2))[0]?.userId;
  const a = mk('a', 'swap', 'swapper');
  const b = mk('b', 'manual', 'hand');
  assert.equal(winner(a, b), 'hand'); // the greater id, whatever the kind
  assert.equal(winner(b, a), 'hand');
  const x = mk('same', 'manual', 'x');
  const y = mk('same', 'manual', 'y');
  assert.equal(winner(x, y), 'y');
  assert.equal(winner(y, x), 'y');
});

test('adjacent overrides of one person merge into one segment, of different people stay apart', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const s = weekly({ overrides: [
    { id: 'a', kind: 'manual', createdAt: 0, userId: 'z', startsAt: t(0), endsAt: t(6) },
    { id: 'b', kind: 'manual', createdAt: 0, userId: 'z', startsAt: t(6), endsAt: t(9) },
    { id: 'c', kind: 'manual', createdAt: 0, userId: 'y', startsAt: t(9), endsAt: t(10) },
  ] });
  assert.deepEqual(brief(overrideTimeline(s, t(0), t(24))), ['2026-03-10T00:00Z..2026-03-10T09:00Z z', '2026-03-10T09:00Z..2026-03-10T10:00Z y']);
});

test('a vacation skips the member: the next free one in rotation covers, the shift splits at the vacation edges', () => {
  const vac: Vacation[] = [{ userId: 'b', startsAt: utc(2026, 3, 11), endsAt: utc(2026, 3, 13) }];
  const s = weekly({ vacations: vac });
  assert.deepEqual(brief(layerTimeline(s, 'primary', utc(2026, 3, 9, 8), utc(2026, 3, 16, 8))), [
    '2026-03-09T08:00Z..2026-03-11T00:00Z b',
    '2026-03-11T00:00Z..2026-03-13T00:00Z c',
    '2026-03-13T00:00Z..2026-03-16T08:00Z b',
  ]);
  // c is on vacation too: the one after c (a) covers
  const both = weekly({ vacations: [...vac, { userId: 'c', startsAt: utc(2026, 3, 11), endsAt: utc(2026, 3, 12) }] });
  assert.deepEqual(brief(layerTimeline(both, 'primary', utc(2026, 3, 11), utc(2026, 3, 13))), ['2026-03-11T00:00Z..2026-03-12T00:00Z a', '2026-03-12T00:00Z..2026-03-13T00:00Z c']);
});

test('everybody on vacation is an explicit nobody, and an override still beats it', () => {
  const day = { startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) };
  const s = weekly({ vacations: ['a', 'b', 'c'].map((userId) => ({ userId, ...day })) });
  const at = utc(2026, 3, 10, 5);
  assert.deepEqual(onCallAt(s, at), { userId: null, source: 'layer', nobody: 'all_on_vacation', criticalOnly: false });
  const withOverride: Schedule = { ...s, overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'z', ...day }] };
  assert.equal(onCallAt(withOverride, at).userId, 'z');
  assert.equal(onCallAt(s, utc(2026, 3, 11, 5)).userId, 'b');
});

test('a missing, empty or broken layer yields nobody with a reason instead of a crash', () => {
  const none = weekly({ layers: [] });
  assert.deepEqual(brief(finalTimeline(none, 0, DAY)), ['1970-01-01T00:00Z..1970-01-02T00:00Z -']);
  assert.equal(onCallAt(none, 5).nobody, 'no_layer');
  assert.equal(onCallAt(weekly({}, { members: [] }), 5).nobody, 'invalid_layer');
  assert.equal(onCallAt(weekly({}, { rotationDays: 0 }), 5).nobody, 'invalid_layer');
});

test('critical-only hours are flagged by local time, also when the window wraps midnight', () => {
  const s = weekly({}, { restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] });
  const night = onCallAt(s, utc(2026, 3, 10, 2)); // 03:00 in Berlin
  assert.equal(night.criticalOnly, true);
  assert.equal(pagesAllowed(night, 'warning'), false);
  assert.equal(pagesAllowed(night, 'critical'), true);
  const day = onCallAt(s, utc(2026, 3, 10, 10));
  assert.equal(day.criticalOnly, false);
  assert.equal(pagesAllowed(day, 'warning'), true);
  assert.equal(onCallAt(s, utc(2026, 3, 10, 6, 59)).criticalOnly, true); // 07:59 local
  assert.equal(onCallAt(s, utc(2026, 3, 10, 7)).criticalOnly, false); // 08:00 local

  const wrap = weekly({}, { restrictions: [{ type: 'critical_only', from: '22:00', to: '06:00' }] });
  assert.equal(onCallAt(wrap, utc(2026, 3, 10, 21)).criticalOnly, true); // 22:00 local
  assert.equal(onCallAt(wrap, utc(2026, 3, 10, 4)).criticalOnly, true); // 05:00 local
  assert.equal(onCallAt(wrap, utc(2026, 3, 10, 12)).criticalOnly, false);
  assert.equal(pagesAllowed({ userId: null, source: 'layer', nobody: 'no_layer', criticalOnly: false }, 'critical'), false);
});

test('overrides are not restricted, and restriction intervals follow the wall clock through DST', () => {
  const o: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) };
  const s = weekly({ overrides: [o] }, { restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] });
  assert.equal(onCallAt(s, utc(2026, 3, 10, 2)).criticalOnly, false);
  const iv = criticalOnlyIntervals(s, 'primary', utc(2026, 3, 28, 12), utc(2026, 3, 31, 12));
  assert.deepEqual(iv.map((i) => [iso(i.start), iso(i.end)]), [
    ['2026-03-28T23:00Z', '2026-03-29T06:00Z'], // 08:00 is already CEST: the window is an hour shorter
    ['2026-03-29T22:00Z', '2026-03-30T06:00Z'],
    ['2026-03-30T22:00Z', '2026-03-31T06:00Z'],
  ]);
  const wrapped = weekly({}, { restrictions: [{ type: 'critical_only', from: '22:00', to: '06:00' }] });
  const merged = criticalOnlyIntervals(wrapped, 'primary', utc(2026, 3, 10, 12), utc(2026, 3, 12, 12));
  assert.deepEqual(merged.map((i) => [iso(i.start), iso(i.end)]), [
    ['2026-03-10T21:00Z', '2026-03-11T05:00Z'],
    ['2026-03-11T21:00Z', '2026-03-12T05:00Z'],
  ]);
});

test('timeline: gapless, no zero-length segments, one row per layer, for any range and with messy overrides', () => {
  const s = weekly({
    layers: [
      { kind: 'primary', rotationDays: 3, members: ['a', 'b', 'c', 'd'], offsetDays: 0 },
      { kind: 'secondary', rotationDays: 5, members: ['x', 'y'], offsetDays: 2 },
    ],
    overrides: [
      { id: '1', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 5, 1), endsAt: utc(2026, 5, 4) },
      { id: '2', kind: 'manual', createdAt: 0, userId: 'a', startsAt: utc(2026, 5, 3), endsAt: utc(2026, 5, 9, 9) },
      { id: '3', kind: 'manual', createdAt: 0, userId: 'q', startsAt: utc(2026, 5, 9, 9), endsAt: utc(2026, 5, 9, 9) }, // zero length: ignored
      { id: '4', kind: 'manual', createdAt: 0, userId: 'b', startsAt: utc(2026, 4, 1), endsAt: utc(2026, 7, 1) },
    ],
    vacations: [{ userId: 'c', startsAt: utc(2026, 5, 2), endsAt: utc(2026, 5, 13) }],
  });
  const from = utc(2026, 4, 20, 3, 17);
  const to = utc(2026, 6, 25, 22, 41);
  const t = timeline(s, from, to);
  assert.deepEqual(t.layers.map((l) => l.kind), ['primary', 'secondary']);
  for (const l of t.layers) assertGaplessAndNonEmpty(l.segments, from, to);
  assertGaplessAndNonEmpty(t.final, from, to);
  t.overrides.forEach((g) => assert.ok(g.end > g.start));
  // adjacent segments never repeat the same (user, source), so they are merged
  t.final.forEach((g, i) => {
    const p = t.final[i - 1];
    if (p) assert.ok(p.userId !== g.userId || p.source !== g.source);
  });
  assert.deepEqual(timeline(weekly(), from, to).layers.map((l) => l.kind), ['primary']);
  assert.deepEqual(timeline(s, to, from).final, []);
});

test('next shift of a user is strictly in the future and respects the horizon', () => {
  const s = weekly();
  const now = utc(2026, 3, 10); // b is on call
  assert.deepEqual(nextShift(s, 'c', now, 30 * DAY), { userId: 'c', start: utc(2026, 3, 16, 8), end: utc(2026, 3, 23, 8) });
  assert.equal(nextShift(s, 'b', now, 30 * DAY)?.start, utc(2026, 3, 30, 7)); // not the shift in progress
  assert.equal(nextShift(s, 'c', now, 3 * DAY), null);
  assert.equal(nextShift(s, 'nobody-here', now, 90 * DAY), null);
  const withOverride = weekly({ overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'c', startsAt: utc(2026, 3, 12), endsAt: utc(2026, 3, 13) }] });
  assert.equal(nextShift(withOverride, 'c', now, 30 * DAY)?.start, utc(2026, 3, 12));
});

test('a person who works an override right after their own shift gets one run, not two reminders', () => {
  const s = weekly({ overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'b', startsAt: utc(2026, 3, 16, 8), endsAt: utc(2026, 3, 17, 8) }] });
  const run = nextShift(s, 'b', utc(2026, 3, 3), 30 * DAY);
  assert.equal(run?.start, utc(2026, 3, 9, 8));
  assert.equal(run?.end, utc(2026, 3, 17, 8));
  // b's own shift continues into the override, so only c's start at 17 Mar is announced
  assert.deepEqual(remindersDue(s, utc(2026, 3, 16), utc(2026, 3, 16, 12)).reminders.map((r) => [r.userId, r.shiftStart]), [['c', utc(2026, 3, 17, 8)]]);
  assert.deepEqual(remindersDue(s, utc(2026, 3, 15), utc(2026, 3, 15, 12)).reminders, []);
});

test('reminders fire 24 h before the shift start, exactly once per window boundary', () => {
  const s = weekly();
  const start = utc(2026, 3, 16, 8); // c starts
  const at = start - 24 * HOUR;
  assert.deepEqual(remindersDue(s, at - HOUR, at), { reminders: [{ userId: 'c', shiftStart: start, remindAt: at }], skipped: null });
  assert.deepEqual(remindersDue(s, at - HOUR, at - 1).reminders, []);
  assert.deepEqual(remindersDue(s, at, at + HOUR).reminders, []); // (since, until]: already sent in the previous window
  assert.deepEqual(remindersDue(s, 5, 5), { reminders: [], skipped: null });
  assert.equal(remindersDue(s, at - HOUR, at, 12 * HOUR).reminders.length, 0); // a different lead moves the moment
  // a worker that asks every 4 hours announces every shift of a month exactly once
  const seen: string[] = [];
  for (let t = utc(2026, 3, 8); t < utc(2026, 4, 8); t += 4 * HOUR) for (const r of remindersDue(s, t, t + 4 * HOUR).reminders) seen.push(`${r.userId} ${iso(r.shiftStart)}`);
  assert.deepEqual(seen, ['b 2026-03-09T08:00Z', 'c 2026-03-16T08:00Z', 'a 2026-03-23T08:00Z', 'b 2026-03-30T07:00Z', 'c 2026-04-06T07:00Z']);
});

test('calendar export gives one event per run, optionally for one user, with stable ids', () => {
  const s = weekly();
  const from = utc(2026, 3, 9, 8);
  const to = utc(2026, 3, 30, 7);
  const all = calendarEvents(s, from, to);
  assert.deepEqual(all.map((e) => [e.userId, e.start, e.end]), [
    ['b', from, utc(2026, 3, 16, 8)],
    ['c', utc(2026, 3, 16, 8), utc(2026, 3, 23, 8)],
    ['a', utc(2026, 3, 23, 8), to],
  ]);
  assert.equal(all[1]?.uid, `s1:primary:c:${utc(2026, 3, 16, 8)}`);
  assert.deepEqual(calendarEvents(s, from, to, 'c').map((e) => e.userId), ['c']);
  const nobody = weekly({ layers: [] });
  assert.deepEqual(calendarEvents(nobody, from, to), []);
});

test('handoff time may carry seconds (a SQL time prints HH:MM:SS) and means the same moment', () => {
  const a = layerTimeline(weekly({ handoffTime: '09:00:00' }), 'primary', utc(2026, 3, 9), utc(2026, 3, 23));
  assert.deepEqual(a, layerTimeline(weekly(), 'primary', utc(2026, 3, 9), utc(2026, 3, 23)));
  const half = layerTimeline(weekly({ handoffTime: '09:00:30' }), 'primary', utc(2026, 3, 9), utc(2026, 3, 11));
  assert.equal(half[1]?.start, utc(2026, 3, 9, 8) + 30_000);
});

test('a malformed handoff time, anchor date, zone or weekday is an explicit nobody, never midnight or 1970', () => {
  const bad: Partial<Schedule>[] = [
    { handoffTime: '9am' },
    { handoffTime: '25:00' },
    { handoffTime: '09:00:61' },
    { anchorDate: '' },
    { anchorDate: '2026-02-30' },
    { timezone: 'Mars/Base' },
    { handoffDow: 9 },
    { handoffDow: 2 }, // the anchor is a Monday
  ];
  for (const over of bad) {
    const s = weekly(over);
    assert.deepEqual(onCallAt(s, utc(2026, 3, 10)), { userId: null, source: 'layer', nobody: 'invalid_schedule', criticalOnly: false }, JSON.stringify(over));
    assert.deepEqual(brief(finalTimeline(s, utc(2026, 3, 9), utc(2026, 3, 10))), ['2026-03-09T00:00Z..2026-03-10T00:00Z -']);
  }
  const withOverride = weekly({ timezone: 'Mars/Base', overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) }] });
  assert.equal(onCallAt(withOverride, utc(2026, 3, 10, 5)).userId, 'z'); // an override needs no zone
  assert.deepEqual(criticalOnlyIntervals(weekly({ timezone: 'Mars/Base' }, { restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] }), 'primary', 0, DAY), []);
});

test('the handoff weekday is ISO: Monday is 1 and Sunday is 7, there is no 0', () => {
  assert.equal(onCallAt(weekly({ handoffDow: 1 }), utc(2026, 3, 10)).userId, 'b');
  assert.equal(onCallAt(weekly({ handoffDow: 0 }), utc(2026, 3, 10)).nobody, 'invalid_schedule');
  const sunday = weekly({ handoffDow: 7, anchorDate: '2026-03-01' });
  assert.equal(onCallAt(sunday, utc(2026, 3, 10)).userId, 'b');
  assert.equal(onCallAt(weekly({ handoffDow: 0, anchorDate: '2026-03-01' }), utc(2026, 3, 10)).nobody, 'invalid_schedule');
});

test('Q-32: an override replaces the primary layer only, whatever its kind', () => {
  const layers: Layer[] = [
    { kind: 'primary', rotationDays: 7, members: ['a', 'b'], offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members: ['x', 'y'], offsetDays: 0 },
  ];
  const o: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) };
  const at = utc(2026, 3, 10, 5);
  assert.equal(onCallAt(weekly({ layers, overrides: [o] }), at, 'secondary').userId, 'y');
  assert.equal(onCallAt(weekly({ layers, overrides: [{ ...o, kind: 'swap' }] }), at, 'secondary').userId, 'y');
  assert.equal(onCallAt(weekly({ layers: layers.slice(0, 1), overrides: [o] }), at, 'secondary').nobody, 'no_layer');
  assert.equal(onCallAt(weekly({ layers, overrides: [o] }), at).userId, 'z');
});

test('onCallAt and the critical-only intervals agree at every instant, in zones with odd transitions', () => {
  const zones: [string, string, string, number][] = [
    ['Europe/Berlin', '2026-10-19', '2026-10-30', 2],
    ['Europe/Berlin', '2026-03-23', '2026-04-02', 2],
    ['America/New_York', '2026-11-02', '2026-11-08', 1],
    ['America/Sao_Paulo', '2018-11-01', '2018-11-06', 0], // DST starts at midnight, the window edge
    ['Australia/Lord_Howe', '2026-04-01', '2026-04-08', 0], // 30-minute shift
    ['Pacific/Apia', '2011-12-27', '2012-01-03', 0], // 30 December 2011 does not exist
    ['America/St_Johns', '2026-03-05', '2026-03-12', 0], // UTC-3:30
    ['Pacific/Honolulu', '2026-03-01', '2026-03-05', 0], // negative offset, no DST
  ];
  for (const [timezone, a, b, hour] of zones) {
    const base = daily(timezone, a, '09:00');
    const s: Schedule = {
      ...base,
      layers: [
        {
          kind: 'primary',
          rotationDays: 1,
          members: ['a', 'b', 'c'],
          offsetDays: 0,
          restrictions: [
            { type: 'critical_only', from: `${String(hour).padStart(2, '0')}:30`, to: '03:30' },
            { type: 'critical_only', from: '22:00', to: '24:00' },
          ],
        },
      ],
    };
    const from = Date.parse(`${a}T00:00:00Z`) - DAY;
    const to = Date.parse(`${b}T00:00:00Z`) + DAY;
    const tl = finalTimeline(s, from, to);
    assertGaplessAndNonEmpty(tl, from, to);
    const crit = criticalOnlyIntervals(s, 'primary', from, to);
    let i = 0;
    let j = 0;
    for (let t = from; t < to; t += 31 * 60_000 + 13_000) {
      while ((tl[i]?.end ?? Infinity) <= t) i++;
      while (j < crit.length && (crit[j]?.end ?? Infinity) <= t) j++;
      const who = onCallAt(s, t);
      assert.equal(who.userId, tl[i]?.userId, `${timezone} ${iso(t)} user`);
      const inWindow = crit[j] !== undefined && (crit[j]?.start ?? Infinity) <= t;
      assert.equal(who.criticalOnly, inWindow, `${timezone} ${iso(t)} critical-only`);
    }
  }
});

test('a window edge inside the repeated autumn hour covers both occurrences', () => {
  const s = weekly({ timezone: 'Europe/Berlin' }, { restrictions: [{ type: 'critical_only', from: '02:30', to: '03:30' }] });
  const second = Date.UTC(2026, 9, 25, 1, 45); // 02:45 CET, the second time the clock shows 02:45
  const first = Date.UTC(2026, 9, 25, 0, 45); // 02:45 CEST
  assert.equal(onCallAt(s, first).criticalOnly, true);
  assert.equal(onCallAt(s, second).criticalOnly, true);
  assert.equal(criticalOnlyIntervals(s, 'primary', first - HOUR, second + 3 * HOUR).length, 1);
});

test('the cost is bounded: two years of daily shifts need a handful of zone lookups per shift, longer ranges are refused', () => {
  const s = weekly({ timezone: 'Europe/Berlin' }, { rotationDays: 1, members: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
  const proto = Intl.DateTimeFormat.prototype;
  const original = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let calls = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, ...args: Parameters<Intl.DateTimeFormat['formatToParts']>) {
    calls++;
    return original.apply(this, args);
  };
  try {
    const from = utc(2026, 1, 1);
    const segs = finalTimeline(s, from, from + MAX_RANGE_MS);
    assertGaplessAndNonEmpty(segs, from, from + MAX_RANGE_MS);
    assert.ok(segs.length >= 730 && segs.length <= 733);
    assert.ok(calls <= 731 * 8, `too many zone lookups: ${calls}`);
  } finally {
    proto.formatToParts = original;
  }
  assert.throws(() => finalTimeline(s, 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => layerTimeline(s, 'primary', 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => overrideTimeline(s, 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => criticalOnlyIntervals(s, 'primary', 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => sameInBothLayers(s, 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => calendarEvents(s, 0, MAX_RANGE_MS + 1), OnCallError);
  assert.throws(() => nextShift(s, 'a', 0, MAX_RANGE_MS + 1), OnCallError);
});

test('nextShift returns the real end even when the horizon cuts the shift', () => {
  const s = weekly();
  const run = nextShift(s, 'c', utc(2026, 3, 10), 7 * DAY); // c starts 16 Mar 08:00Z, the horizon ends 17 Mar
  assert.deepEqual(run, { userId: 'c', start: utc(2026, 3, 16, 8), end: utc(2026, 3, 23, 8) });
  const long = weekly({ overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'c', startsAt: utc(2026, 3, 23, 8), endsAt: utc(2026, 5, 13) }] });
  assert.equal(nextShift(long, 'c', utc(2026, 3, 10), 7 * DAY)?.end, utc(2026, 5, 13)); // a run longer than one search chunk
});

test('calendar uids and bounds do not depend on the export window', () => {
  const s = weekly({ overrides: [{ id: 'o', kind: 'manual', createdAt: 0, userId: 'c', startsAt: utc(2026, 3, 23, 8), endsAt: utc(2026, 5, 13) }] });
  const clipped = calendarEvents(s, utc(2026, 4, 10), utc(2026, 4, 12), 'c');
  const wide = calendarEvents(s, utc(2026, 3, 1), utc(2026, 7, 1), 'c');
  assert.equal(clipped.length, 1);
  assert.deepEqual(clipped[0], { uid: `s1:primary:c:${utc(2026, 3, 16, 8)}`, scheduleId: 's1', userId: 'c', start: utc(2026, 3, 16, 8), end: utc(2026, 5, 13) });
  assert.ok(wide.some((e) => e.uid === clipped[0]?.uid));
  assert.equal(new Set(wide.map((e) => e.uid)).size, wide.length);
});

test('reminders cover the reserve layer and shifts created late', () => {
  const layers: Layer[] = [
    { kind: 'primary', rotationDays: 7, members: ['a', 'b'], offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members: ['x', 'y'], offsetDays: 0 },
  ];
  const s = weekly({ layers });
  const start = utc(2026, 3, 9, 8); // y starts
  assert.deepEqual(remindersDue(s, start - 25 * HOUR, start - 23 * HOUR, undefined, 'secondary').reminders, [{ userId: 'y', shiftStart: start, remindAt: start - 24 * HOUR }]);
  assert.deepEqual(remindersDue(s, start - 25 * HOUR, start - 23 * HOUR).reminders.map((r) => r.userId), ['b']);
  assert.deepEqual(reminderForNewShift('z', start, start - 2 * HOUR), { userId: 'z', shiftStart: start, remindAt: start - 2 * HOUR }); // too late for 24 h: now
  assert.deepEqual(reminderForNewShift('z', start, start - 3 * DAY), { userId: 'z', shiftStart: start, remindAt: start - 24 * HOUR });
  assert.equal(reminderForNewShift('z', start, start), null);
});

test('N3: reminders after a first start (since = 0) or a long outage still go out, and the skipped part is reported', () => {
  const s = weekly();
  const until = utc(2026, 3, 15, 12); // c starts on 16 Mar 08:00Z, the reminder was due on 15 Mar 08:00Z
  const due = [{ userId: 'c', shiftStart: utc(2026, 3, 16, 8), remindAt: utc(2026, 3, 15, 8) }];
  assert.deepEqual(remindersDue(s, 0, until), { reminders: due, skipped: { since: 0, until: until - DAY } });
  assert.deepEqual(remindersDue(s, until - MAX_RANGE_MS * 3, until), { reminders: due, skipped: { since: until - MAX_RANGE_MS * 3, until: until - DAY } });
  assert.deepEqual(remindersDue(s, until - DAY, until), { reminders: due, skipped: null }); // exactly one lead back: nothing is skipped
  assert.deepEqual(remindersDue(s, until - DAY - 1, until).skipped, { since: until - DAY - 1, until: until - DAY });
  // the boundary of a shift that begins right now: it is not announced any more, one that begins in a millisecond is
  const start = utc(2026, 3, 16, 8);
  assert.deepEqual(remindersDue(s, 0, start).reminders, []);
  assert.deepEqual(remindersDue(s, 0, start - 1).reminders, due);
});

test('N3: a reminder window that runs backwards and a malformed lead are typed errors', () => {
  const s = weekly();
  assert.throws(() => remindersDue(s, 10, 9), { name: 'OnCallError', code: 'bad_range', field: 'until' });
  for (const lead of [0, -1, MIN_REMINDER_LEAD_MS - 1, MAX_REMINDER_LEAD_MS + 1, Number.NaN]) {
    assert.throws(() => remindersDue(s, 0, 10, lead), { name: 'OnCallError', code: 'bad_duration', field: 'leadMs' });
    assert.throws(() => reminderForNewShift('a', 10, 5, lead), { name: 'OnCallError', code: 'bad_duration', field: 'leadMs' });
  }
  assert.equal(remindersDue(s, 0, utc(2026, 3, 15), MAX_REMINDER_LEAD_MS).reminders.length, 5); // up to 14 Apr
  remindersDue(s, 0, 10, MIN_REMINDER_LEAD_MS);
});

function zoneLookups<T>(limit: number, run: () => T): { value: T; calls: number } {
  const proto = Intl.DateTimeFormat.prototype;
  const original = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let calls = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, ...args: Parameters<Intl.DateTimeFormat['formatToParts']>) {
    if (++calls > limit) throw new Error(`more than ${limit} zone lookups`);
    return original.apply(this, args);
  };
  try {
    const value = run();
    return { value, calls };
  } finally {
    proto.formatToParts = original;
  }
}

test('N6: the calendar of 731 days of daily shifts with 300 vacations and 300 overrides costs a few lookups per day', () => {
  const from = utc(2026, 1, 1);
  const members = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const vacations: Vacation[] = Array.from({ length: 300 }, (_, i) => ({ userId: members[i % 7] ?? 'a', startsAt: from + i * 2 * DAY + 3 * HOUR, endsAt: from + i * 2 * DAY + 30 * HOUR }));
  const overrides: Override[] = Array.from({ length: 300 }, (_, i) => ({ id: `o${i}`, kind: 'manual', createdAt: i, userId: 'z', startsAt: from + i * 2 * DAY + 13 * HOUR, endsAt: from + i * 2 * DAY + 14 * HOUR }));
  const s = weekly({ vacations, overrides }, { rotationDays: 1, members });
  const { value } = zoneLookups(731 * 6, () => calendarEvents(s, from, from + MAX_RANGE_MS));
  assert.ok(value.length > 1300);
  const plain = weekly({ vacations }, { rotationDays: 1, members });
  const { calls } = zoneLookups(731 * 5, () => calendarEvents(plain, from, from + MAX_RANGE_MS));
  assert.ok(calls >= 731); // the counter counts
  zoneLookups(731 * 5, () => calendarEvents(plain, from, from + MAX_RANGE_MS, 'a'));
  // a window inside one shift looks at that shift and its neighbours, however long the schedule is
  zoneLookups(60, () => calendarEvents(plain, from + 100 * DAY, from + 100 * DAY + HOUR));
});

test('N6: a chain of overrides is followed, an override of centuries costs no lookups per day', () => {
  const start = utc(2026, 3, 16, 8); // c's shift
  const overrides: Override[] = Array.from({ length: 40 }, (_, i) => ({ id: `o${i}`, kind: 'manual', createdAt: i, userId: 'c', startsAt: start + (7 + i) * DAY, endsAt: start + (8 + i) * DAY }));
  const chain = weekly({ timezone: 'UTC', handoffTime: '08:00', overrides });
  assert.deepEqual(calendarEvents(chain, start + 20 * DAY, start + 21 * DAY).map((e) => [e.start, e.end]), [[start, start + 49 * DAY]]); // until b takes over on 4 May
  const century: Override = { id: 'c', kind: 'manual', createdAt: 1, userId: 'z', startsAt: utc(1990, 1, 1), endsAt: MAX_INSTANT };
  const { value } = zoneLookups(40, () => calendarEvents(weekly({ overrides: [century] }, { rotationDays: 1 }), start, start + DAY));
  assert.deepEqual(value.map((e) => [e.start, e.end]), [[utc(1990, 1, 1), MAX_INSTANT]]);
});

test('thousands of overlapping overrides are one sweep: steps grow with their number, not with its square', () => {
  const n = 2000;
  const reads = (overrides: Override[]): number => {
    let count = 0;
    const watched = overrides.map((o) => new Proxy(o, { get: (target, key, receiver): unknown => (count++, Reflect.get(target, key, receiver)) }));
    assert.equal(overrideTimeline(weekly({ overrides: watched }), 0, 10 * n).length > 0, true);
    return count;
  };
  const nested = Array.from({ length: n }, (_, i): Override => ({ id: `o${i}`, kind: 'manual', createdAt: 1, userId: `u${i}`, startsAt: i, endsAt: 2 * n - i }));
  assert.ok(reads(nested) < n * 120, `${reads(nested)} field reads`); // n log n; comparing every pair would be 4 million
  const t = overrideTimeline(weekly({ overrides: nested.map((o, i) => ({ ...o, createdAt: i })) }), 0, 10 * n);
  assert.equal(t.length, 2 * n - 1);
  assert.deepEqual([t[0]?.userId, t[n - 1]?.userId, t[2 * n - 2]?.userId], ['u0', `u${n - 1}`, 'u0']);
});

test('I9: a rotation of one member has one event per shift, with real handoffs and a uid that no window changes', () => {
  const s = weekly({}, { members: ['solo'] });
  const shift = { start: utc(2026, 3, 16, 8), end: utc(2026, 3, 23, 8) };
  const uid = `s1:primary:solo:${shift.start}`;
  const windows: [number, number][] = [
    [utc(2026, 3, 18), utc(2026, 3, 19)],
    [shift.start, shift.end],
    [utc(2026, 1, 1), utc(2027, 1, 1)],
    [utc(2025, 4, 1), utc(2027, 3, 1)],
    [shift.end - 1, shift.end + 1],
  ];
  for (const [from, to] of windows) {
    const found = calendarEvents(s, from, to).filter((e) => e.uid === uid);
    assert.deepEqual(found, [{ uid, scheduleId: 's1', userId: 'solo', ...shift }]);
  }
  assert.equal(calendarEvents(s, shift.start, shift.end).length, 1);
  const year = calendarEvents(s, utc(2026, 3, 2, 8), utc(2027, 3, 1, 8));
  assert.equal(year.length, 52);
  year.forEach((e, i) => assert.equal(e.start, i === 0 ? utc(2026, 3, 2, 8) : year[i - 1]?.end));
  assert.deepEqual(nextShift(s, 'solo', utc(2026, 3, 18), 30 * DAY), { userId: 'solo', start: utc(2026, 3, 23, 8), end: utc(2026, 3, 30, 7) });
  assert.deepEqual(nextShift(s, 'solo', utc(2026, 3, 18), 6 * DAY), { userId: 'solo', start: utc(2026, 3, 23, 8), end: utc(2026, 3, 30, 7) });
  // the same when everybody else is away for years
  const away = weekly({ vacations: ['a', 'b'].map((userId) => ({ userId, startsAt: utc(2020, 1, 1), endsAt: utc(2040, 1, 1) })) });
  for (const [from, to] of windows) assert.ok(calendarEvents(away, from, to).some((e) => e.uid === `s1:primary:c:${shift.start}` && e.end === shift.end));
});

test('I9: every event has the same uid and bounds in any window that touches it', () => {
  const s = weekly(
    {
      overrides: [
        { id: '1', kind: 'manual', createdAt: 1, userId: 'a', startsAt: utc(2026, 3, 18), endsAt: utc(2026, 3, 20) },
        { id: '2', kind: 'swap', createdAt: 2, userId: 'b', startsAt: utc(2026, 3, 22), endsAt: utc(2026, 4, 9) },
        { id: '3', kind: 'manual', createdAt: 3, userId: 'c', startsAt: utc(2026, 4, 1), endsAt: utc(2026, 4, 2) },
      ],
      vacations: [{ userId: 'c', startsAt: utc(2026, 4, 5), endsAt: utc(2026, 5, 1, 13) }],
    },
    { rotationDays: 2 },
  );
  for (const kind of ['primary', 'secondary'] as const) {
    const layers: Layer[] = [...s.layers, { kind: 'secondary', rotationDays: 3, members: ['c', 'a'], offsetDays: 1 }];
    for (const rules of [RULES, { samePersonBothLayers: 'forbid' } as const]) {
      const full: Schedule = { ...s, layers, rules };
      const all = calendarEvents(full, utc(2026, 2, 1), utc(2026, 6, 1), undefined, kind);
      const text = (e: { uid: string; start: number; end: number }): string => `${e.uid} ${iso(e.start)} ${iso(e.end)}`;
      const reference = new Set(all.map(text));
      assert.equal(new Set(all.map((e) => e.uid)).size, all.length);
      for (let t = utc(2026, 3, 1); t < utc(2026, 5, 1); t += 17 * HOUR) {
        const got = calendarEvents(full, t, t + 5 * HOUR, undefined, kind);
        for (const e of got) assert.ok(reference.has(text(e)), text(e));
        const expected = all.filter((e) => e.start < t + 5 * HOUR && e.end > t);
        assert.deepEqual(got, expected);
      }
    }
  }
});

test('a shift boundary is a handoff: a cover followed by the own shift is two shifts, a shift continued by an override is one', () => {
  const cover = weekly({ vacations: [{ userId: 'b', startsAt: utc(2026, 3, 8), endsAt: utc(2026, 3, 20) }] }); // c covers b, then has the own shift
  assert.deepEqual(calendarEvents(cover, utc(2026, 3, 10), utc(2026, 3, 20)).map((e) => [e.userId, iso(e.start), iso(e.end)]), [
    ['c', '2026-03-09T08:00Z', '2026-03-16T08:00Z'],
    ['c', '2026-03-16T08:00Z', '2026-03-23T08:00Z'],
  ]);
  assert.deepEqual(finalTimeline(cover, utc(2026, 3, 10), utc(2026, 3, 20)).length, 1); // R1 draws one bar
  // inside one shift the vacation edges of somebody else do not cut the event
  const irrelevant = weekly({ vacations: [{ userId: 'a', startsAt: utc(2026, 3, 11), endsAt: utc(2026, 3, 12) }] });
  assert.equal(calendarEvents(irrelevant, utc(2026, 3, 10), utc(2026, 3, 13)).length, 1);
});

test('samePersonBothLayers acts on the actual assignment at a moment, not on the membership', () => {
  const layers: Layer[] = [
    { kind: 'primary', rotationDays: 7, members: ['a', 'b'], offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members: ['b', 'a'], offsetDays: 0 }, // the same people, never at the same time
  ];
  const forbid: ScheduleRules = { samePersonBothLayers: 'forbid' };
  const from = utc(2026, 3, 9, 8);
  const to = utc(2026, 3, 16, 8);
  const shared = weekly({ layers, rules: forbid });
  assert.deepEqual(sameInBothLayers(shared, from, to), []);
  assert.deepEqual(brief(effectiveTimeline(shared, 'secondary', from, to)), ['2026-03-09T08:00Z..2026-03-16T08:00Z a']);

  // b (primary) is away for a day, a covers and is the reserve as well
  const vacations: Vacation[] = [{ userId: 'b', startsAt: utc(2026, 3, 11), endsAt: utc(2026, 3, 12) }];
  const overlap = weekly({ layers, vacations, rules: forbid });
  assert.deepEqual(sameInBothLayers(overlap, from, to), [{ userId: 'a', start: utc(2026, 3, 11), end: utc(2026, 3, 12) }]);
  assert.deepEqual(brief(effectiveTimeline(overlap, 'secondary', from, to)), [
    '2026-03-09T08:00Z..2026-03-11T00:00Z a',
    '2026-03-11T00:00Z..2026-03-12T00:00Z -',
    '2026-03-12T00:00Z..2026-03-16T08:00Z a',
  ]);
  assert.deepEqual(onCallAt(overlap, utc(2026, 3, 11, 5), 'secondary'), { userId: null, source: 'layer', nobody: 'same_as_primary', criticalOnly: false });
  assert.equal(onCallAt(overlap, utc(2026, 3, 11, 5), 'primary').userId, 'a');
  assert.equal(onCallAt(weekly({ layers, vacations }), utc(2026, 3, 11, 5), 'secondary').userId, 'a'); // 'allow'
  // an override of the primary counts too, also when it ends inside the piece
  const o: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'a', startsAt: utc(2026, 3, 13), endsAt: utc(2026, 3, 14) };
  assert.deepEqual(sameInBothLayers(weekly({ layers, overrides: [o] }), from, to), [{ userId: 'a', start: o.startsAt, end: o.endsAt }]);
  // everybody away: two empty layers are not one person
  const empty = weekly({ layers, rules: forbid, vacations: ['a', 'b'].map((userId) => ({ userId, startsAt: from, endsAt: to })) });
  assert.deepEqual(sameInBothLayers(empty, from, to), []);
  assert.equal(onCallAt(empty, from, 'secondary').nobody, 'all_on_vacation');
});

test('a zero-length or reversed vacation is no vacation', () => {
  for (const endsAt of [utc(2026, 3, 11), utc(2026, 3, 10)]) {
    const s = weekly({ vacations: [{ userId: 'b', startsAt: utc(2026, 3, 11), endsAt }] });
    assert.equal(onCallAt(s, utc(2026, 3, 11)).userId, 'b');
    assert.equal(calendarEvents(s, utc(2026, 3, 10), utc(2026, 3, 12)).length, 1);
  }
});

test('overlapping and touching vacations of one person are one absence', () => {
  const v = (a: number, b: number): Vacation => ({ userId: 'b', startsAt: utc(2026, 3, a), endsAt: utc(2026, 3, b) });
  const s = weekly({ vacations: [v(12, 13), v(10, 15), v(11, 12), v(15, 16)] });
  assert.deepEqual(brief(layerTimeline(s, 'primary', utc(2026, 3, 9, 8), utc(2026, 3, 16, 8))), [
    '2026-03-09T08:00Z..2026-03-10T00:00Z b',
    '2026-03-10T00:00Z..2026-03-16T00:00Z c',
    '2026-03-16T00:00Z..2026-03-16T08:00Z b',
  ]);
});

test('a shift of no length (a local day that does not exist) is passed over', () => {
  const s = daily('Pacific/Apia', '2011-12-27', '09:00'); // 30 December 2011 did not exist there
  const from = utc(2011, 12, 28);
  const to = utc(2012, 1, 3);
  assertGaplessAndNonEmpty(finalTimeline(s, from, to), from, to);
  const events = calendarEvents(s, from, to);
  events.forEach((e, i) => {
    assert.ok(e.end > e.start);
    if (i > 0) assert.equal(e.start, events[i - 1]?.end);
  });
  for (let t = from; t < to; t += HOUR) assert.equal(calendarEvents(s, t, t + 1).length, 1, iso(t));
});

test('the first and the last instants are usable, the ones beyond are typed errors', () => {
  const s = weekly();
  assert.notEqual(onCallAt(s, 0).userId, null);
  assert.notEqual(onCallAt(s, MAX_INSTANT).userId, null);
  assert.throws(() => onCallAt(s, -1), OnCallError);
  assert.throws(() => onCallAt(s, MAX_INSTANT + 1), OnCallError);
  assert.equal(calendarEvents(s, 0, 1).length, 1);
  assert.equal(calendarEvents(s, MAX_INSTANT - 1, MAX_INSTANT).length, 1);
  assert.equal(MAX_OFFSET_DAYS, 366);
});

test('one vacation inside another of the same person is one absence', () => {
  const v = (a: number, b: number): Vacation => ({ userId: 'b', startsAt: utc(2026, 3, a), endsAt: utc(2026, 3, b) });
  for (const vacations of [[v(10, 15), v(11, 12)], [v(11, 12), v(10, 15)]]) {
    assert.equal(onCallAt(weekly({ vacations }), utc(2026, 3, 13)).userId, 'c');
    assert.equal(onCallAt(weekly({ vacations }), utc(2026, 3, 15)).userId, 'b');
  }
});

test('a vacation that is not a pair of instants is not in force', () => {
  for (const over of [{ endsAt: Infinity }, { startsAt: -Infinity }, { startsAt: -1 }, { endsAt: MAX_INSTANT + 1 }]) {
    const s = weekly({ vacations: [{ userId: 'b', startsAt: utc(2026, 3, 1), endsAt: utc(2026, 4, 1), ...over }] });
    assert.equal(onCallAt(s, utc(2026, 3, 11)).userId, 'b', JSON.stringify(over));
  }
});

test('segments say why nobody is on call, and only then; an empty range has no segments', () => {
  const t = utc(2026, 3, 10);
  assert.deepEqual(finalTimeline(weekly({ layers: [] }), t, t + 1), [{ start: t, end: t + 1, userId: null, source: 'layer', nobody: 'no_layer' }]);
  assert.deepEqual(finalTimeline(weekly(), t, t + 1), [{ start: t, end: t + 1, userId: 'b', source: 'layer' }]);
  const around: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: t - DAY, endsAt: t + DAY };
  for (const s of [weekly(), weekly({ layers: [] }), weekly({ overrides: [around] })]) {
    for (const to of [t, t - 1]) {
      assert.deepEqual(timeline(s, t, to), { layers: [{ kind: 'primary', segments: [] }], overrides: [], final: [] });
      assert.deepEqual(criticalOnlyIntervals(s, 'primary', t, to), []);
      assert.deepEqual(calendarEvents(s, t, to), []);
      assert.deepEqual(sameInBothLayers(s, t, to), []);
    }
  }
});

test('critical-only windows that touch are one interval', () => {
  const s = weekly({}, { restrictions: [{ type: 'critical_only', from: '22:00', to: '24:00' }, { type: 'critical_only', from: '00:00', to: '06:00' }] });
  assert.deepEqual(criticalOnlyIntervals(s, 'primary', utc(2026, 3, 10, 12), utc(2026, 3, 11, 12)).map((i) => [iso(i.start), iso(i.end)]), [['2026-03-10T21:00Z', '2026-03-11T05:00Z']]);
});

test('the engine agrees with a literal reading of the rules on random schedules', () => {
  let seed = 20261201;
  const rnd = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const from = utc(2026, 3, 20);
  const to = utc(2026, 4, 12); // the Berlin spring transition is inside
  const names = ['a', 'b', 'c', 'd'];
  const pick = (): string => names[rnd(4)] ?? 'a';
  const span = (): { startsAt: number; endsAt: number } => {
    const startsAt = from - 3 * DAY + rnd(26 * 24) * HOUR;
    return { startsAt, endsAt: startsAt + rnd(120) * HOUR }; // zero length happens too
  };
  const known = new Map<string, number>();
  const startOf = (day: number, zone: string): number => {
    const key = `${zone} ${day}`;
    const found = known.get(key) ?? localToUtc(day, 9 * HOUR, zone);
    known.set(key, found);
    return found;
  };
  const literalLayer = (s: Schedule, l: Layer, t: number): string | null => {
    let k = -60;
    const start = (i: number): number => startOf(Date.parse(`${s.anchorDate}T00:00:00Z`) / DAY + l.offsetDays + i * l.rotationDays, s.timezone);
    while (start(k + 1) <= t) k++;
    const n = l.members.length;
    for (let j = 0; j < n; j++) {
      const m = l.members[(((k + j) % n) + n) % n] ?? null;
      if (!s.vacations.some((v) => v.userId === m && v.startsAt <= t && t < v.endsAt)) return m;
    }
    return null;
  };
  const literalPrimary = (s: Schedule, l: Layer, t: number): string | null => {
    const over = s.overrides.filter((o) => o.startsAt <= t && t < o.endsAt && !s.vacations.some((v) => v.userId === o.userId && v.startsAt <= t && t < v.endsAt)).sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1))[0];
    return over ? over.userId : literalLayer(s, l, t);
  };
  for (let round = 0; round < 20; round++) {
    const layer = (kind: Layer['kind']): Layer => ({ kind, rotationDays: 1 + rnd(4), members: Array.from({ length: 1 + rnd(4) }, pick), offsetDays: rnd(5) - 2 });
    const p = layer('primary');
    const r = layer('secondary');
    const s = weekly({
      timezone: round % 2 === 0 ? 'UTC' : 'Europe/Berlin',
      rules: { samePersonBothLayers: round % 3 === 0 ? 'allow' : 'forbid' },
      layers: [p, r],
      overrides: Array.from({ length: rnd(6) }, (_, i): Override => ({ id: `o${i}`, kind: rnd(2) === 0 ? 'manual' : 'swap', createdAt: rnd(3), userId: pick(), ...span() })),
      vacations: Array.from({ length: rnd(5) }, (): Vacation => ({ userId: pick(), ...span() })),
    });
    const final = finalTimeline(s, from, to);
    const reserve = effectiveTimeline(s, 'secondary', from, to);
    const both = sameInBothLayers(s, from, to);
    assertGaplessAndNonEmpty(final, from, to);
    assertGaplessAndNonEmpty(reserve, from, to);
    const at = (segs: readonly Segment[], t: number): string | null | undefined => segs.find((g) => g.start <= t && t < g.end)?.userId;
    assert.equal(onCallAt(s, utc(2026, 4, 1, round)).userId, at(final, utc(2026, 4, 1, round)));
    for (let t = from; t < to; t += HOUR * (2 + rnd(9))) {
      const primary = literalPrimary(s, p, t);
      const second = literalLayer(s, r, t);
      const same = primary !== null && primary === second;
      assert.equal(at(final, t), primary, `round ${round} ${iso(t)} primary`);
      assert.equal(both.some((b) => b.userId === primary && b.start <= t && t < b.end), same, `round ${round} ${iso(t)} both`);
      assert.equal(at(reserve, t), same && s.rules.samePersonBothLayers === 'forbid' ? null : second, `round ${round} ${iso(t)} reserve`);
    }
  }
});

test('moments on both layers are merged per person, across handoffs too, and never across people', () => {
  const both = (members: string[]): Layer[] => [
    { kind: 'primary', rotationDays: 7, members, offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members, offsetDays: 0 },
  ];
  const from = utc(2026, 3, 9, 8);
  const to = utc(2026, 3, 23, 8);
  assert.deepEqual(sameInBothLayers(weekly({ layers: both(['a']) }), from, to), [{ userId: 'a', start: from, end: to }]);
  assert.deepEqual(sameInBothLayers(weekly({ layers: both(['a', 'b']) }), from, to), [
    { userId: 'b', start: from, end: utc(2026, 3, 16, 8) },
    { userId: 'a', start: utc(2026, 3, 16, 8), end: to },
  ]);
  const gap: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 11), endsAt: utc(2026, 3, 12) };
  assert.deepEqual(sameInBothLayers(weekly({ layers: both(['a']), overrides: [gap] }), from, to), [
    { userId: 'a', start: from, end: gap.startsAt },
    { userId: 'a', start: gap.endsAt, end: to },
  ]);
});

test('edges to the millisecond: a critical-only window, an override from the first instant', () => {
  const s = weekly({}, { restrictions: [{ type: 'critical_only', from: '22:00', to: '23:00' }] });
  const start = utc(2026, 3, 10, 21);
  assert.deepEqual([start - 1, start, start + HOUR - 1, start + HOUR].map((t) => onCallAt(s, t).criticalOnly), [false, true, true, false]);
  const o: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: 0, endsAt: DAY };
  assert.deepEqual(calendarEvents(weekly({ overrides: [o] }), HOUR, 2 * HOUR).map((e) => [e.start, e.end]), [[0, DAY]]);
});
