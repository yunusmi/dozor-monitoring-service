import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY,
  HOUR,
  MAX_RANGE_MS,
  calendarEvents,
  criticalOnlyIntervals,
  finalTimeline,
  layerTimeline,
  nextShift,
  onCallAt,
  overrideTimeline,
  pagesAllowed,
  reminderForNewShift,
  remindersDue,
  timeline,
} from './index.ts';
import type { Layer, Override, Schedule, ScheduleRules, Segment, Vacation } from './index.ts';

const utc = (y: number, m: number, d: number, h = 0, mi = 0): number => Date.UTC(y, m - 1, d, h, mi);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16) + 'Z';
const brief = (segs: readonly Segment[]): string[] => segs.map((g) => `${iso(g.start)}..${iso(g.end)} ${g.userId ?? '-'}`);

const RULES: ScheduleRules = { dowNumbering: 'sunday0', overridesApplyTo: 'primary', overlapWinner: 'newer', samePersonBothLayers: 'allow' };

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
  const handoffDow = new Date(`${anchorDate}T00:00:00Z`).getUTCDay();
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

test('overlapping manual overrides: "newer" lets the later creation win, "narrower" the shorter span', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const mk = (id: string, userId: string, a: number, b: number, createdAt: number): Override => ({ id, kind: 'manual', userId, startsAt: t(a), endsAt: t(b), createdAt });
  const overrides = [mk('o1', 'p', 0, 12, 1), mk('o2', 'q', 6, 9, 2), mk('o3', 'r', 6, 18, 3), mk('o4', 'w', 18, 20, 4), mk('o5', 'v', 18, 20, 4)];
  const newer = weekly({ overrides });
  assert.deepEqual(brief(overrideTimeline(newer, t(0), t(24))), [
    '2026-03-10T00:00Z..2026-03-10T06:00Z p',
    '2026-03-10T06:00Z..2026-03-10T18:00Z r', // o3 was created last
    '2026-03-10T18:00Z..2026-03-10T20:00Z v', // same creation instant: the greater id wins
  ]);
  const narrower = weekly({ overrides, rules: { ...RULES, overlapWinner: 'narrower' } });
  assert.deepEqual(brief(overrideTimeline(narrower, t(0), t(24))), [
    '2026-03-10T00:00Z..2026-03-10T06:00Z p',
    '2026-03-10T06:00Z..2026-03-10T09:00Z q',
    '2026-03-10T09:00Z..2026-03-10T18:00Z r', // o1 and o3 are both 12 h: the newer one
    '2026-03-10T18:00Z..2026-03-10T20:00Z v',
  ]);
  // the input order does not matter
  for (const rules of [RULES, { ...RULES, overlapWinner: 'narrower' as const }]) {
    const a = weekly({ overrides, rules });
    const b = weekly({ overrides: [...overrides].reverse(), rules });
    assert.deepEqual(overrideTimeline(a, t(0), t(24)), overrideTimeline(b, t(0), t(24)));
  }
});

test('a swap override beats manual ones whatever their creation time or span', () => {
  const t = (h: number): number => utc(2026, 3, 10, h);
  const manual: Override = { id: 'm', kind: 'manual', userId: 'm', startsAt: t(8), endsAt: t(9), createdAt: 100 };
  const swap: Override = { id: 's', kind: 'swap', userId: 'w', startsAt: t(0), endsAt: t(24), createdAt: 1 };
  for (const overlapWinner of ['newer', 'narrower'] as const) {
    const s = weekly({ overrides: [manual, swap], rules: { ...RULES, overlapWinner } });
    assert.deepEqual(brief(overrideTimeline(s, t(0), t(24))), ['2026-03-10T00:00Z..2026-03-11T00:00Z w']);
  }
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

test('weekday numbering is a rule: ISO counts Monday as 1 and Sunday as 7', () => {
  const iso = { ...RULES, dowNumbering: 'iso' as const };
  assert.equal(onCallAt(weekly({ rules: iso, handoffDow: 1 }), utc(2026, 3, 10)).userId, 'b');
  assert.equal(onCallAt(weekly({ rules: iso, handoffDow: 0 }), utc(2026, 3, 10)).nobody, 'invalid_schedule');
  const sunday = weekly({ rules: iso, handoffDow: 7, anchorDate: '2026-03-01' });
  assert.equal(onCallAt(sunday, utc(2026, 3, 10)).userId, 'b');
  assert.equal(onCallAt(weekly({ handoffDow: 7, anchorDate: '2026-03-01' }), utc(2026, 3, 10)).nobody, 'invalid_schedule'); // 7 is not a sunday0 weekday
});

test('overrides replace the reserve layer only when the rule says so', () => {
  const layers: Layer[] = [
    { kind: 'primary', rotationDays: 7, members: ['a', 'b'], offsetDays: 0 },
    { kind: 'secondary', rotationDays: 7, members: ['x', 'y'], offsetDays: 0 },
  ];
  const o: Override = { id: 'o', kind: 'manual', createdAt: 0, userId: 'z', startsAt: utc(2026, 3, 10), endsAt: utc(2026, 3, 11) };
  const at = utc(2026, 3, 10, 5);
  assert.equal(onCallAt(weekly({ layers, overrides: [o] }), at, 'secondary').userId, 'y');
  assert.equal(onCallAt(weekly({ layers, overrides: [o], rules: { ...RULES, overridesApplyTo: 'all_layers' } }), at, 'secondary').userId, 'z');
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
  const original = proto.formatToParts;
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
  assert.throws(() => finalTimeline(s, 0, MAX_RANGE_MS + 1), RangeError);
  assert.throws(() => layerTimeline(s, 'primary', 0, MAX_RANGE_MS + 1), RangeError);
  assert.throws(() => overrideTimeline(s, 0, MAX_RANGE_MS + 1), RangeError);
  assert.throws(() => nextShift(s, 'a', 0, MAX_RANGE_MS + 1), RangeError);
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
  assert.deepEqual(remindersDue(s, start - 25 * HOUR, start - 23 * HOUR, undefined, 'secondary'), [{ userId: 'y', shiftStart: start, remindAt: start - 24 * HOUR }]);
  assert.deepEqual(remindersDue(s, start - 25 * HOUR, start - 23 * HOUR).map((r) => r.userId), ['b']);
  assert.deepEqual(reminderForNewShift('z', start, start - 2 * HOUR), { userId: 'z', shiftStart: start, remindAt: start - 2 * HOUR }); // too late for 24 h: now
  assert.deepEqual(reminderForNewShift('z', start, start - 3 * DAY), { userId: 'z', shiftStart: start, remindAt: start - 24 * HOUR });
  assert.equal(reminderForNewShift('z', start, start), null);
});
