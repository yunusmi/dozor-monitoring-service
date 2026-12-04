import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CRON_INSTANT_OUT_OF_RANGE, CronInstantRangeError, canEverFire, canonicalTimeZone, evaluateHeartbeat, firesInZone, isDstPolicy, isValidTimeZone, nextFire, parseCron, previousFire } from './index.ts';
import type { CronSchedule, DstPolicy } from './index.ts';

const SHIFT: DstPolicy = { overlap: 'first', gap: 'shift' };
const BOTH: DstPolicy = { overlap: 'both', gap: 'shift' };
const next = (s: CronSchedule, tz: string, t: number, dst: DstPolicy = SHIFT): number | null => nextFire(s, tz, t, dst);
const prev = (s: CronSchedule, tz: string, t: number, dst: DstPolicy = SHIFT): number | null => previousFire(s, tz, t, dst);
const sched = (expr: string): CronSchedule => {
  const r = parseCron(expr);
  assert.ok(r.ok, `parse ${expr}`);
  return r.schedule;
};
const utc = (y: number, mo: number, d: number, h = 0, mi = 0): number => Date.UTC(y, mo - 1, d, h, mi);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

test('DST gap policies differ: shift moves by the jump, gap_end fires at the transition, skip does not fire', () => {
  const daily = sched('30 2 * * *');
  const t0 = utc(2026, 3, 8, 5);
  assert.equal(iso(next(daily, 'America/New_York', t0, { overlap: 'first', gap: 'shift' })), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
  assert.equal(iso(next(daily, 'America/New_York', t0, { overlap: 'first', gap: 'gap_end' })), '2026-03-08T07:00:00.000Z'); // 03:00 EDT
  assert.equal(iso(next(daily, 'America/New_York', t0, { overlap: 'first', gap: 'skip' })), '2026-03-09T06:30:00.000Z');
  assert.equal(iso(prev(daily, 'America/New_York', utc(2026, 3, 8, 12), { overlap: 'first', gap: 'gap_end' })), '2026-03-08T07:00:00.000Z');
  assert.equal(iso(prev(daily, 'America/New_York', utc(2026, 3, 8, 12), { overlap: 'first', gap: 'skip' })), '2026-03-07T07:30:00.000Z');
});

test('DST overlap policies: sub-daily schedules are not blind in the repeated hour with "both"', () => {
  const every20 = sched('*/20 * * * *');
  const fires = (dst: DstPolicy): string[] => {
    const out: string[] = [];
    let t = utc(2026, 11, 1, 4, 50); // 00:50 EDT
    for (let i = 0; i < 9; i++) {
      const n = next(every20, 'America/New_York', t, dst);
      assert.ok(n !== null);
      out.push(new Date(n).toISOString().slice(11, 16));
      t = n;
    }
    return out;
  };
  // 01:00-01:59 happens twice: first as EDT (05:00Z), then as EST (06:00Z)
  assert.deepEqual(fires(BOTH), ['05:00', '05:20', '05:40', '06:00', '06:20', '06:40', '07:00', '07:20', '07:40']);
  assert.deepEqual(fires(SHIFT), ['05:00', '05:20', '05:40', '07:00', '07:20', '07:40', '08:00', '08:20', '08:40']);
  assert.equal(iso(next(sched('30 1 * * *'), 'America/New_York', utc(2026, 11, 1, 4), BOTH)), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(next(sched('30 1 * * *'), 'America/New_York', utc(2026, 11, 1, 5, 30), BOTH)), '2026-11-01T06:30:00.000Z');
  assert.equal(iso(prev(sched('30 1 * * *'), 'America/New_York', utc(2026, 11, 1, 6, 45), BOTH)), '2026-11-01T06:30:00.000Z');
});

test('a gap that crosses midnight (Nuuk, Scoresbysund, 28/29 Mar 2026)', () => {
  // 23:00 jumps to 00:00 of the next day: 23:30 on the 28th does not exist
  for (const tz of ['America/Nuuk', 'America/Scoresbysund']) {
    const s = sched('30 23 * * *');
    const before = utc(2026, 3, 28, 12);
    assert.equal(iso(next(s, tz, before, { overlap: 'first', gap: 'shift' })), '2026-03-29T01:30:00.000Z', tz);
    assert.equal(iso(next(s, tz, before, { overlap: 'first', gap: 'gap_end' })), '2026-03-29T01:00:00.000Z', tz);
    assert.equal(iso(next(s, tz, before, { overlap: 'first', gap: 'skip' })), '2026-03-30T00:30:00.000Z', tz);
    // asked from the small hours of the 29th (the local day the shifted fire lands in)
    assert.equal(iso(next(s, tz, utc(2026, 3, 29, 1, 10))), '2026-03-29T01:30:00.000Z', tz);
    assert.equal(iso(next(s, tz, utc(2026, 3, 29, 1, 30))), '2026-03-30T00:30:00.000Z', tz);
    // mirror: previousFire
    assert.equal(iso(prev(s, tz, utc(2026, 3, 29, 1, 40))), '2026-03-29T01:30:00.000Z', tz);
    assert.equal(iso(prev(s, tz, utc(2026, 3, 29, 1, 20))), '2026-03-28T01:30:00.000Z', tz);
    assert.equal(iso(prev(s, tz, utc(2026, 3, 29, 1, 40), { overlap: 'first', gap: 'gap_end' })), '2026-03-29T01:00:00.000Z', tz);
  }
  // a regular fire of the next local day that is earlier than the shifted one wins
  assert.equal(iso(next(sched('45 0 * * *'), 'America/Nuuk', utc(2026, 3, 28, 23))), '2026-03-29T01:45:00.000Z');
  assert.equal(iso(next(sched('15 0,23 * * *'), 'America/Nuuk', utc(2026, 3, 28, 12), { overlap: 'first', gap: 'shift' })), '2026-03-29T01:15:00.000Z');
  assert.equal(iso(prev(sched('15 0,23 * * *'), 'America/Nuuk', utc(2026, 3, 29, 2), { overlap: 'first', gap: 'shift' })), '2026-03-29T01:15:00.000Z');
});

test('30-minute DST jump (Lord Howe, 4 Oct 2026 02:00 -> 02:30)', () => {
  const s = sched('15 2 * * *');
  const t0 = utc(2026, 10, 3, 12);
  assert.equal(iso(next(s, 'Australia/Lord_Howe', t0, { overlap: 'first', gap: 'shift' })), '2026-10-03T15:45:00.000Z'); // 02:15 + 30 min
  assert.equal(iso(next(s, 'Australia/Lord_Howe', t0, { overlap: 'first', gap: 'gap_end' })), '2026-10-03T15:30:00.000Z');
  assert.equal(iso(next(sched('45 2 * * *'), 'Australia/Lord_Howe', t0, SHIFT)), '2026-10-03T15:45:00.000Z'); // 02:45 exists
  assert.equal(iso(next(sched('0 9 * * *'), 'Australia/Lord_Howe', utc(2026, 6, 1))), '2026-06-01T22:30:00.000Z'); // +10:30
});

test('fast path agrees with a minute-by-minute oracle around transitions', () => {
  const cases: [string, number][] = [
    ['Europe/Berlin', utc(2026, 3, 28, 12)],
    ['Europe/Berlin', utc(2026, 10, 24, 12)],
    ['America/New_York', utc(2026, 3, 7, 12)],
    ['America/New_York', utc(2026, 10, 31, 12)],
    ['Australia/Lord_Howe', utc(2026, 4, 4, 0)],
  ];
  for (const [tz, start] of cases) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: 'numeric', minute: 'numeric' });
    const s = sched('*/30 1-3 * * *');
    const end = start + 3 * 86_400_000;
    const expected: number[] = [];
    for (let t = start; t < end; t += 60_000) {
      const parts = f.formatToParts(t);
      const h = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
      const m = Number(parts.find((p) => p.type === 'minute')?.value);
      if (h >= 1 && h <= 3 && m % 30 === 0) expected.push(t);
    }
    const policy: DstPolicy = { overlap: 'both', gap: 'skip' };
    const got: number[] = [];
    for (let t = start - 1; ; ) {
      const n = next(s, tz, t, policy);
      assert.ok(n !== null);
      if (n >= end) break;
      got.push(n);
      t = n;
    }
    assert.deepEqual(got.map(iso), expected.map(iso), tz);
    const back: number[] = [];
    for (let u = end - 1; ; ) {
      const p = prev(s, tz, u, policy);
      assert.ok(p !== null);
      if (p < start) break;
      back.push(p);
      u = p - 1;
    }
    assert.deepEqual(back.reverse().map(iso), expected.map(iso), `${tz} backwards`);
  }
});

test('`* * * * *` is cheap: a constant number of Intl calls and no scan of the day', () => {
  const proto = Intl.DateTimeFormat.prototype;
  const original = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let calls = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) {
    calls++;
    return original.call(this, date);
  };
  try {
    const s = sched('* * * * *');
    const t = utc(2026, 12, 1, 12, 7);
    assert.equal(iso(next(s, 'Europe/Berlin', t)), '2026-12-01T12:08:00.000Z');
    assert.equal(iso(prev(s, 'Europe/Berlin', t)), '2026-12-01T12:07:00.000Z');
    assert.ok(calls <= 40, `${calls} Intl calls`);
    calls = 0;
    const started = performance.now();
    for (let i = 0; i < 200; i++) next(s, 'America/New_York', t + i * 60_000);
    assert.ok(performance.now() - started < 2000);
    assert.ok(calls <= 200 * 20, `${calls} Intl calls`);
  } finally {
    proto.formatToParts = original;
  }
});

test('both `*` forms of a day field are unrestricted: `*/2` with a weekday needs both to match', () => {
  const s = sched('0 0 */2 * fri');
  assert.equal(s.domRestricted, false);
  assert.equal(s.dowRestricted, true);
  // Fridays of Dec 2026: 4, 11, 18, 25; the step list 1,3,5,...: only 11 and 25 are both
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 1))), '2026-12-11T00:00:00.000Z');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 11))), '2026-12-25T00:00:00.000Z');
  assert.equal(sched('0 0 * * fri').domRestricted, false);
  assert.equal(sched('0 0 * * */2').dowRestricted, false);
  // restricted both: either matches
  const either = sched('0 0 1-15/2 * fri');
  assert.equal(either.domRestricted, true);
  assert.equal(iso(next(either, 'UTC', utc(2026, 12, 1))), '2026-12-03T00:00:00.000Z');
  assert.equal(iso(next(either, 'UTC', utc(2026, 12, 3))), '2026-12-04T00:00:00.000Z');
});

test('weekday ranges may end with sun: fri-sun', () => {
  assert.deepEqual([...sched('0 0 * * fri-sun').daysOfWeek].sort(), [0, 5, 6]);
  assert.deepEqual([...sched('0 0 * * 5-7').daysOfWeek].sort(), [0, 5, 6]);
  assert.equal(parseCron('0 0 * * sun-fri').ok, true);
  assert.equal(parseCron('0 0 * * fri-0').ok, false);
  const days = (dow: string): number[] => [...sched(`0 0 * * ${dow}`).daysOfWeek].sort();
  assert.deepEqual(days('sun-sun'), [0]);
  assert.deepEqual(days('sun-sun/2'), [0]);
  assert.deepEqual(days('SUN-Sun/7'), [0]);
  assert.deepEqual(days('0-sun'), [0]);
  assert.deepEqual(days('7-sun'), [0]);
  assert.deepEqual(days('sat-sun'), [0, 6]);
  assert.deepEqual(days('mon-sun'), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(days('mon-sun/2'), [0, 1, 3, 5]);
  assert.deepEqual(days('sun-mon'), [0, 1]);
  assert.deepEqual(days('0-7'), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(iso(next(sched('0 0 * * sun-sun'), 'UTC', utc(2026, 12, 1))), '2026-12-06T00:00:00.000Z');
  assert.equal(iso(next(sched('0 0 * * fri-sun'), 'UTC', utc(2026, 12, 3))), '2026-12-04T00:00:00.000Z');
  assert.equal(iso(next(sched('0 0 * * fri-sun'), 'UTC', utc(2026, 12, 5, 12))), '2026-12-06T00:00:00.000Z');
  assert.equal(iso(next(sched('0 0 * * fri-sun'), 'UTC', utc(2026, 12, 6))), '2026-12-11T00:00:00.000Z');
});

test('rare schedules are found; schedules that never fire are detected', () => {
  // 29 Feb on a Sunday
  const s = sched('0 0 29 2 */7');
  assert.equal(iso(next(s, 'UTC', utc(2026, 1, 1))), '2032-02-29T00:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2031, 1, 1))), '2004-02-29T00:00:00.000Z');
  assert.equal(canEverFire(sched('0 0 31 2 *')), false);
  assert.equal(canEverFire(sched('0 0 31 4,6,9,11 *')), false);
  assert.equal(canEverFire(sched('0 0 30-31 2 *')), false);
  assert.equal(canEverFire(sched('0 0 29 2 *')), true);
  assert.equal(canEverFire(sched('0 0 31 2 mon')), true); // either day field is enough
});

test('time zone names: undefined and junk are rejected, spellings share a canonical name', () => {
  for (const bad of [undefined, null, 5, '', 'x'.repeat(65), 'Mars/Base']) assert.equal(isValidTimeZone(bad), false, String(bad));
  assert.equal(canonicalTimeZone('europe/berlin'), canonicalTimeZone('Europe/Berlin'));
  assert.equal(canonicalTimeZone(undefined), null);
  assert.throws(() => nextFire(sched('0 0 * * *'), undefined as unknown as string, 0, SHIFT), RangeError);
});

test('the formatter cache stays bounded and keeps working after eviction', () => {
  for (let i = 0; i < 80; i++) assert.ok(isValidTimeZone(`Etc/GMT+${(i % 12) + 1}`));
  for (let i = 0; i < 100; i++) assert.ok(isValidTimeZone(`${i % 2 ? 'ASIA' : 'asia'}/tokyo`));
  assert.equal(iso(next(sched('0 9 * * *'), 'Asia/Tokyo', utc(2026, 11, 30, 12))), '2026-12-01T00:00:00.000Z');
});

test('parse rejects the usual malformed numbers', () => {
  for (const e of ['1000 * * * *', '*/1000 * * * *', '-1 * * * *', '1- * * * *', '- * * * *', '*/ * * * *', '1.5 * * * *']) {
    assert.equal(parseCron(e).ok, false, e);
  }
});

// Counts the Intl formatting calls (the cost of a time zone) made by `run`.
function intlCalls(run: () => void): number {
  const proto = Intl.DateTimeFormat.prototype;
  const original = (proto as { formatToParts: (this: Intl.DateTimeFormat, date?: Date | number) => Intl.DateTimeFormatPart[] }).formatToParts;
  let calls = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) {
    calls++;
    return original.call(this, date);
  };
  try {
    run();
  } finally {
    proto.formatToParts = original;
  }
  return calls;
}

const POLICIES: readonly DstPolicy[] = (['first', 'both'] as const).flatMap((overlap) =>
  (['shift', 'gap_end', 'skip'] as const).map((gap) => ({ overlap, gap })),
);

test('N-3: one evaluation of `* * * * *` on the day before, of and after a transition takes at most 200 Intl calls', () => {
  const s = sched('* * * * *');
  const transitions: [string, number][] = [
    ['America/New_York', utc(2026, 3, 8, 7)],
    ['America/New_York', utc(2026, 11, 1, 6)],
    ['America/Nuuk', utc(2026, 3, 29, 1)],
    ['Australia/Lord_Howe', utc(2026, 10, 3, 15, 30)],
    ['Europe/Berlin', utc(2026, 10, 25, 1)],
  ];
  for (const [tz, at] of transitions) {
    for (const dst of POLICIES) {
      for (let h = -60; h <= 60; h += 12) {
        const nowMs = at + h * 3_600_000 + 1000;
        const calls = intlCalls(() =>
          evaluateHeartbeat({
            schedule: s,
            timeZone: tz,
            graceMin: 5,
            nowMs,
            events: { ping: nowMs - 60_000, start: null, finish: null, fail: null, firstStart: null },
            sinceMs: 0,
            startedRun: { startCovers: 'nothing', maxRunMs: null, startClearsFail: false },
            dst,
          }),
        );
        assert.ok(calls > 0 && calls <= 200, `${tz} ${h} h: ${calls} Intl calls`);
      }
    }
  }
});

test('N-3: a transition is searched for once per search, not once per day or per fire time', () => {
  const around = utc(2026, 3, 8, 7);
  for (const expr of ['* * * * *', '0 * * * *']) {
    for (let h = -48; h <= 48; h += 6) {
      const calls = intlCalls(() => {
        next(sched(expr), 'America/New_York', around + h * 3_600_000);
        prev(sched(expr), 'America/New_York', around + h * 3_600_000);
      });
      // two searches of ~18 calls, two probes for each of at most 4 days, the local day itself
      assert.ok(calls <= 2 * (18 + 8 + 1), `${expr} ${h} h: ${calls} Intl calls`);
    }
  }
});

test('N-3: a schedule that only falls into the gap never fires under skip, and that is found out cheaply', () => {
  const now = utc(2026, 12, 1);
  const cases: [string, string][] = [
    ['* 2 8-14 3 */7', 'America/New_York'],
    ['30 2 14 3 */7', 'America/New_York'],
    ['*/5 2 25-31 3 */7', 'Europe/Berlin'],
    ['15 1 25-31 3 */7', 'Europe/London'],
    ['59 23 24-31 3 */6', 'America/Nuuk'], // Saturdays and Sundays before the jump at 00:00: some of them exist
  ];
  for (const [expr, tz] of cases) {
    for (const dst of POLICIES) {
      const fires = dst.gap !== 'skip' || tz === 'America/Nuuk';
      const calls = intlCalls(() => assert.equal(firesInZone(sched(expr), tz, now, dst), fires, `${expr} ${tz} ${dst.gap}`));
      assert.ok(calls <= 250, `${expr} ${tz}: ${calls} Intl calls`);
      const back = intlCalls(() => {
        // the rules of today hold for all the years of the horizon, except in New York (see below)
        if (tz.startsWith('Europe')) assert.equal(prev(sched(expr), tz, now, dst) !== null, fires, `${expr} ${tz} ${dst.gap} backwards`);
        else prev(sched(expr), tz, now, dst);
      });
      assert.ok(back <= 250, `${expr} ${tz} backwards: ${back} Intl calls`);
    }
  }
  // until 2006 the clock of New York jumped in April
  assert.equal(iso(prev(sched('* 2 8-14 3 */7'), 'America/New_York', now, { overlap: 'first', gap: 'skip' })), '2006-03-12T07:59:00.000Z');
  // fires in some years only: 29 February is never in a gap, 29 March always is when it is a Sunday
  const rare = sched('30 2 29 2,3 */7');
  const skip: DstPolicy = { overlap: 'first', gap: 'skip' };
  assert.equal(iso(next(rare, 'Europe/Berlin', now, skip)), '2032-02-29T01:30:00.000Z');
  assert.equal(iso(next(rare, 'Europe/Berlin', utc(2032, 3, 1), skip)), '2060-02-29T01:30:00.000Z');
  assert.equal(firesInZone(rare, 'Europe/Berlin', now, skip), true);
  assert.equal(firesInZone(sched('0 0 31 2 *'), 'Europe/Berlin', now, SHIFT), false);
});

test('a calendar that never matches costs nothing: no Intl call, no scan', () => {
  const impossible = sched('* * 30,31 2 *');
  let results: (number | null)[] = [];
  const calls = intlCalls(() => {
    results = [next(impossible, 'America/New_York', utc(2026, 1, 1)), prev(impossible, 'America/New_York', utc(2026, 1, 1))];
  });
  assert.deepEqual(results, [null, null]);
  assert.equal(calls, 0);
});

test('the horizon covers the longest wait of the calendar: 40 years for 29 February on a weekday', () => {
  const s = sched('0 0 29 2 */7');
  assert.equal(iso(next(s, 'UTC', utc(2088, 2, 29))), '2128-02-29T00:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2128, 2, 29) - 1)), '2088-02-29T00:00:00.000Z');
  let longest = 0;
  for (let dow = 0; dow < 7; dow++) {
    const dates: number[] = [];
    for (let y = 2000; y <= 2400; y += 4) {
      const d = new Date(Date.UTC(y, 1, 29));
      if (d.getUTCMonth() === 1 && d.getUTCDay() === dow) dates.push(y);
    }
    dates.push((dates[0] ?? 0) + 400);
    for (let i = 1; i < dates.length; i++) longest = Math.max(longest, (dates[i] ?? 0) - (dates[i - 1] ?? 0));
  }
  assert.equal(longest, 40);
});

test('the clock goes back over midnight (St. Johns, 7 Nov 2010, 00:01 -> 23:01): the next local day has already fired', () => {
  const midnight = sched('0 0 * * *');
  const first = utc(2010, 11, 7, 2, 30); // 00:00 NDT of the 7th
  // 23:30 NST, shown for the second time: the local day is the 6th again
  assert.equal(iso(prev(midnight, 'America/St_Johns', utc(2010, 11, 7, 3, 0))), iso(first));
  assert.equal(iso(next(midnight, 'America/St_Johns', utc(2010, 11, 7, 3, 0))), '2010-11-08T03:30:00.000Z');
  assert.equal(iso(next(midnight, 'America/St_Johns', utc(2010, 11, 7, 3, 0), BOTH)), '2010-11-07T03:30:00.000Z');
  // 23:30 NST of the 6th comes after 00:00 NDT of the 7th
  const s = sched('0,30 0,23 * * *');
  assert.equal(iso(next(s, 'America/St_Johns', utc(2010, 11, 7, 2, 0), BOTH)), iso(first));
  assert.equal(iso(next(s, 'America/St_Johns', first, BOTH)), '2010-11-07T03:00:00.000Z');
});

test('a fire moved past midnight is compared with the fires of the next day (Pyongyang, 4 May 2018, 23:30 -> 00:00)', () => {
  const s = sched('0,45 0,23 * * *');
  // 23:45 of the 4th does not exist and becomes 00:15 of the 5th, later than 00:00 of the 5th
  assert.equal(iso(next(s, 'Asia/Pyongyang', utc(2018, 5, 4, 14, 30))), '2018-05-04T15:00:00.000Z');
  assert.equal(iso(next(s, 'Asia/Pyongyang', utc(2018, 5, 4, 15, 0))), '2018-05-04T15:15:00.000Z');
  assert.equal(iso(prev(s, 'Asia/Pyongyang', utc(2018, 5, 4, 15, 20))), '2018-05-04T15:15:00.000Z');
  assert.equal(iso(prev(s, 'Asia/Pyongyang', utc(2018, 5, 4, 15, 14))), '2018-05-04T15:00:00.000Z');
});

test('the formatter cache keeps 128 zones (LRU) and knows a zone by any ASCII spelling', () => {
  const zones = Intl.supportedValuesOf('timeZone');
  assert.ok(zones.length >= 300);
  const Original = Intl.DateTimeFormat;
  let created = 0;
  const Counting = new Proxy(Original, {
    construct(target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      created++;
      return new target(...args);
    },
  });
  const use = (names: readonly string[]): number => {
    created = 0;
    for (const z of names) assert.ok(isValidTimeZone(z), z);
    return created;
  };
  Object.defineProperty(Intl, 'DateTimeFormat', { value: Counting, configurable: true, writable: true });
  try {
    use(zones.slice(200, 328)); // flush whatever earlier tests left
    use(zones.slice(0, 128));
    assert.equal(use(zones.slice(0, 128).map((z) => z.toUpperCase())), 0, '128 zones are kept, whatever the spelling');
    use(zones.slice(0, 1)); // the oldest one is used again: it is the newest now
    assert.equal(use(zones.slice(128, 129)), 1, 'the 129th is new');
    assert.equal(use(zones.slice(0, 1)), 0, 'a used zone survives');
    assert.equal(use(zones.slice(2, 129)), 0, 'the others are still there');
    assert.equal(use(zones.slice(1, 2)), 1, 'the least recently used one was dropped');
  } finally {
    Object.defineProperty(Intl, 'DateTimeFormat', { value: Original, configurable: true, writable: true });
  }
});

test('a Kelvin-sign spelling of a zone stays invalid, cold or cached', () => {
  const kelvin = 'Asia/To\u212Ayo';
  assert.equal(isValidTimeZone(kelvin), false);
  assert.ok(isValidTimeZone('Asia/Tokyo'));
  assert.equal(isValidTimeZone(kelvin), false);
  assert.equal(nextFire(sched('0 9 * * *'), 'Asia/Tokyo', utc(2026, 11, 30, 12), SHIFT) !== null, true);
  assert.throws(() => nextFire(sched('0 9 * * *'), kelvin, utc(2026, 11, 30, 12), SHIFT), RangeError);
});

// T-108 (T-015): an instant that is not a date is a RangeError, never a wrong answer. Since T-128 cron.ts validates the
// instant itself (assertInstant: integer, within the Date range minus the search horizon) and throws CronInstantRangeError.
test('an instant outside the Date range or not finite is a RangeError, not a fire time', () => {
  const daily = sched('0 0 * * *');
  const MAX_DATE = 8.64e15;
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => nextFire(daily, 'UTC', bad, SHIFT), RangeError, `next ${bad}`);
    assert.throws(() => previousFire(daily, 'UTC', bad, SHIFT), RangeError, `previous ${bad}`);
    assert.throws(() => firesInZone(daily, 'UTC', bad, SHIFT), RangeError, `fires ${bad}`);
  }
  // beyond the last date, and so near it that the search would leave the range
  for (const bad of [MAX_DATE, MAX_DATE + 1, MAX_DATE - 1, MAX_DATE - 3 * 86_400_000]) assert.throws(() => nextFire(daily, 'UTC', bad, SHIFT), RangeError, `next ${bad}`);
  for (const bad of [MAX_DATE + 1, MAX_DATE - 1]) assert.throws(() => previousFire(daily, 'UTC', bad, SHIFT), RangeError, `previous ${bad}`);
  // and an answer that is a date is never outside the range
  const late = nextFire(daily, 'UTC', 0, SHIFT);
  // daily at 00:00 UTC: the first fire after the epoch is the next midnight, exactly
  assert.equal(late, 86_400_000);
});

test('the DST policy is checked, not assumed', () => {
  for (const dst of POLICIES) assert.equal(isDstPolicy(dst), true);
  for (const bad of [undefined, null, 'first', {}, { overlap: 'first' }, { gap: 'skip' }, { overlap: 'last', gap: 'skip' }, { overlap: 'first', gap: 'x' }]) {
    assert.equal(isDstPolicy(bad), false, JSON.stringify(bad));
    assert.throws(() => nextFire(sched('0 0 * * *'), 'UTC', 0, bad as unknown as DstPolicy), RangeError);
    assert.throws(() => previousFire(sched('0 0 * * *'), 'UTC', 0, bad as unknown as DstPolicy), RangeError);
  }
});

test('a transition of another year is reused only when it is confirmed: the date and the time of day of a jump change', () => {
  const skip: DstPolicy = { overlap: 'first', gap: 'skip' };
  // Tehran jumped at 00:00 on 21 Mar 2020 and on 22 Mar 2021: 00:30 of the 21st is missing in 2020 only
  assert.equal(iso(next(sched('30 0 21 3 *'), 'Asia/Tehran', utc(2020, 3, 1), skip)), '2021-03-20T21:00:00.000Z');
  // St. Johns jumps at 02:00 since 2012, before it was 00:01: 02:30 exists on the second Sunday of March 2011
  assert.equal(iso(prev(sched('30 2 8-14 3 */7'), 'America/St_Johns', utc(2026, 12, 1), skip)), '2011-03-13T05:00:00.000Z');
  // forward over the same change: 00:30 is missing in 2010 and 2011 and exists in 2012
  assert.equal(iso(next(sched('30 0 8-14 3 */7'), 'America/St_Johns', utc(2010, 1, 1), skip)), '2012-03-11T04:00:00.000Z');
});

// T-128: the instant is validated by cron.ts itself with a typed error the API can map (code CRON_INSTANT_OUT_OF_RANGE).
test('T-128: a bad instant is a typed CronInstantRangeError with a stable code, for next, previous and firesInZone', () => {
  const daily = sched('0 0 * * *');
  const MAX_DATE = 8.64e15;
  const margin = 50 * 366 * 86_400_000;
  const bad: unknown[] = [
    NaN,
    Infinity,
    -Infinity,
    MAX_DATE + 1,
    -MAX_DATE - 1,
    MAX_DATE,
    -MAX_DATE,
    MAX_DATE - 86_400_000,
    -MAX_DATE + 86_400_000,
    1.5,
    0.1,
    -2.5,
    '0',
    null,
    undefined,
    {},
    10n,
    true,
  ];
  const calls: Array<[string, (t: number) => unknown]> = [
    ['next', (t) => nextFire(daily, 'UTC', t, SHIFT)],
    ['previous', (t) => previousFire(daily, 'UTC', t, SHIFT)],
    ['firesInZone', (t) => firesInZone(daily, 'UTC', t, SHIFT)],
  ];
  for (const [name, call] of calls) {
    for (const t of bad) {
      assert.throws(
        () => call(t as number),
        (e: unknown) => e instanceof RangeError && e instanceof CronInstantRangeError && e.name === 'CronInstantRangeError' && e.code === CRON_INSTANT_OUT_OF_RANGE && e.code === 'CRON_INSTANT_OUT_OF_RANGE',
        `${name} ${String(t)}`,
      );
    }
  }
  // the named boundary cases of the task
  assert.throws(() => previousFire(daily, 'UTC', MAX_DATE, SHIFT), CronInstantRangeError);
  assert.throws(() => nextFire(daily, 'UTC', -MAX_DATE, SHIFT), CronInstantRangeError);
  // a search that would leave the range on either side, not only the first day
  assert.throws(() => nextFire(daily, 'UTC', MAX_DATE - margin / 2, SHIFT), CronInstantRangeError);
  assert.throws(() => previousFire(daily, 'UTC', -MAX_DATE + margin / 2, SHIFT), CronInstantRangeError);
  // valid instants, including a negative zero, are unchanged
  assert.equal(nextFire(daily, 'UTC', 0, SHIFT), 86_400_000);
  assert.equal(nextFire(daily, 'UTC', -0, SHIFT), 86_400_000);
  assert.equal(previousFire(daily, 'UTC', 86_400_000, SHIFT), 86_400_000);
  assert.equal(firesInZone(daily, 'UTC', 0, SHIFT), true);
  assert.equal(nextFire(daily, 'UTC', -86_400_000 * 36_500, SHIFT), -86_400_000 * 36_499);
});

// T-139: at the largest accepted instant the search still walks the whole horizon and never ends in an untyped error.
test('the largest accepted instant walks the whole horizon with a gap-skipping schedule without an untyped error', () => {
  const MAX = 8.64e15 - (41 * 366 + 3) * 86_400_000;
  const rare = sched('* 2 8-14 3 */7');
  const skip: DstPolicy = { overlap: 'first', gap: 'skip' };
  for (const t of [MAX, -MAX]) {
    for (const call of [() => nextFire(rare, 'America/New_York', t, skip), () => previousFire(rare, 'America/New_York', t, skip), () => firesInZone(rare, 'America/New_York', t, skip)]) {
      try {
        const r = call();
        assert.ok(r === null || typeof r === 'boolean' || (Number.isInteger(r) && Math.abs(r) <= 8.64e15), `answer ${String(r)}`);
      } catch (e) {
        assert.ok(e instanceof CronInstantRangeError, `untyped error at ${t}: ${String(e)}`);
      }
    }
  }
  assert.throws(() => nextFire(rare, 'America/New_York', MAX + 1, skip), CronInstantRangeError);
});
