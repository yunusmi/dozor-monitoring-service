import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY,
  HOUR,
  calendarEvents,
  criticalOnlyIntervals,
  finalTimeline,
  layerTimeline,
  nextShift,
  onCallAt,
  overrideTimeline,
  pagesAllowed,
  remindersDue,
  timeline,
} from './index.ts';
import type { Layer, Override, Schedule, Segment, Vacation } from './index.ts';

const utc = (y: number, m: number, d: number, h = 0, mi = 0): number => Date.UTC(y, m - 1, d, h, mi);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16) + 'Z';
const brief = (segs: readonly Segment[]): string[] => segs.map((g) => `${iso(g.start)}..${iso(g.end)} ${g.userId ?? '-'}`);

function weekly(over: Partial<Schedule> = {}, layer: Partial<Layer> = {}): Schedule {
  return {
    id: 's1',
    timezone: 'Europe/Berlin',
    handoffDow: 1,
    handoffTime: '09:00',
    anchorDate: '2026-03-02', // a Monday
    layers: [{ kind: 'primary', rotationDays: 7, members: ['a', 'b', 'c'], offsetDays: 0, ...layer }],
    overrides: [],
    vacations: [],
    ...over,
  };
}

function daily(timezone: string, anchorDate: string, handoffTime: string): Schedule {
  return weekly({ timezone, anchorDate, handoffTime }, { rotationDays: 1 });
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
  const o: Override = { id: 'o1', userId: 'z', startsAt: utc(2026, 3, 10, 12), endsAt: utc(2026, 3, 11, 12) };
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

test('overlapping overrides: later start wins, then the shorter, then the greater id', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const mk = (id: string, userId: string, a: number, b: number): Override => ({ id, userId, startsAt: t(a), endsAt: t(b) });
  const s = weekly({ overrides: [mk('o1', 'p', 0, 12), mk('o2', 'q', 6, 9), mk('o3', 'r', 6, 18), mk('o4', 'w', 18, 20), mk('o5', 'v', 18, 20)] });
  assert.deepEqual(brief(overrideTimeline(s, t(0), t(24))), [
    '2026-03-10T00:00Z..2026-03-10T06:00Z p',
    '2026-03-10T06:00Z..2026-03-10T09:00Z q', // same start as o3: the shorter wins
    '2026-03-10T09:00Z..2026-03-10T18:00Z r', // o3 starts later than o1
    '2026-03-10T18:00Z..2026-03-10T20:00Z v', // identical o4 and o5: the greater id wins
  ]);
  // the input order does not matter
  const reversed = weekly({ overrides: [...s.overrides].reverse() });
  assert.deepEqual(overrideTimeline(reversed, t(0), t(24)), overrideTimeline(s, t(0), t(24)));
});

test('adjacent overrides of one person merge into one segment, of different people stay apart', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const s = weekly({ overrides: [
    { id: 'a', userId: 'z', startsAt: t(0), endsAt: t(6) },
    { id: 'b', userId: 'z', startsAt: t(6), endsAt: t(9) },
    { id: 'c', userId: 'y', startsAt: t(9), endsAt: t(10) },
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
  const withOverride = { ...s, overrides: [{ id: 'o', userId: 'z', ...day }] };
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
  const o: Override = { id: 'o', userId: 'z', startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) };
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
      { id: '1', userId: 'z', startsAt: utc(2026, 5, 1), endsAt: utc(2026, 5, 4) },
      { id: '2', userId: 'a', startsAt: utc(2026, 5, 3), endsAt: utc(2026, 5, 9, 9) },
      { id: '3', userId: 'q', startsAt: utc(2026, 5, 9, 9), endsAt: utc(2026, 5, 9, 9) }, // zero length: ignored
      { id: '4', userId: 'b', startsAt: utc(2026, 4, 1), endsAt: utc(2026, 7, 1) },
    ],
    vacations: [{ userId: 'c', startsAt: utc(2026, 5, 2), endsAt: utc(2026, 5, 20) }],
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

test('a multi-year range with a daily rotation stays cheap and correct', () => {
  const s = weekly({}, { rotationDays: 1, members: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
  const from = utc(2024, 1, 1);
  const to = utc(2029, 1, 1);
  const segs = finalTimeline(s, from, to);
  assertGaplessAndNonEmpty(segs, from, to);
  assert.ok(segs.length > 1800 && segs.length < 1900);
});

test('next shift of a user is strictly in the future and respects the horizon', () => {
  const s = weekly();
  const now = utc(2026, 3, 10); // b is on call
  assert.deepEqual(nextShift(s, 'c', now, 30 * DAY), { userId: 'c', start: utc(2026, 3, 16, 8), end: utc(2026, 3, 23, 8) });
  assert.equal(nextShift(s, 'b', now, 30 * DAY)?.start, utc(2026, 3, 30, 7)); // not the shift in progress
  assert.equal(nextShift(s, 'c', now, 3 * DAY), null);
  assert.equal(nextShift(s, 'nobody-here', now, 90 * DAY), null);
  const withOverride = weekly({ overrides: [{ id: 'o', userId: 'c', startsAt: utc(2026, 3, 12), endsAt: utc(2026, 3, 13) }] });
  assert.equal(nextShift(withOverride, 'c', now, 30 * DAY)?.start, utc(2026, 3, 12));
});

test('a person who works an override right after their own shift gets one run, not two reminders', () => {
  const s = weekly({ overrides: [{ id: 'o', userId: 'b', startsAt: utc(2026, 3, 16, 8), endsAt: utc(2026, 3, 17, 8) }] });
  const run = nextShift(s, 'b', utc(2026, 3, 3), 30 * DAY);
  assert.equal(run?.start, utc(2026, 3, 9, 8));
  assert.equal(run?.end, utc(2026, 3, 17, 8));
  // b's own shift continues into the override, so only c's start at 17 Mar is announced
  assert.deepEqual(remindersDue(s, utc(2026, 3, 14), utc(2026, 3, 17)).map((r) => r.userId), ['c']);
});

test('reminders fire 24 h before the shift start, exactly once per window boundary', () => {
  const s = weekly();
  const start = utc(2026, 3, 16, 8); // c starts
  const at = start - 24 * HOUR;
  assert.deepEqual(remindersDue(s, at - HOUR, at), [{ userId: 'c', shiftStart: start, remindAt: at }]);
  assert.deepEqual(remindersDue(s, at - HOUR, at - 1), []);
  assert.deepEqual(remindersDue(s, at, at + HOUR), []); // (since, until]: already sent in the previous window
  const wide = remindersDue(s, utc(2026, 3, 8), utc(2026, 4, 8));
  assert.deepEqual(wide.map((r) => r.userId), ['b', 'c', 'a', 'b', 'c']);
  assert.ok(wide.every((r) => r.remindAt === r.shiftStart - 24 * HOUR));
  assert.deepEqual(remindersDue(s, 5, 5), []);
  assert.equal(remindersDue(s, at - HOUR, at, 12 * HOUR).length, 0); // a different lead moves the moment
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
  assert.equal(all[1]?.uid, `s1:c:${utc(2026, 3, 16, 8)}`);
  assert.deepEqual(calendarEvents(s, from, to, 'c').map((e) => e.userId), ['c']);
  const nobody = weekly({ layers: [] });
  assert.deepEqual(calendarEvents(nobody, from, to), []);
});
