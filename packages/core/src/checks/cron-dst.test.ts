import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canEverFire, canonicalTimeZone, isValidTimeZone, nextFire, parseCron, previousFire } from './index.ts';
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
  const original = proto.formatToParts;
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
