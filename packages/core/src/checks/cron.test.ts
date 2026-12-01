import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidTimeZone, nextFire, parseCron, previousFire } from './index.ts';
import type { CronSchedule, DstPolicy } from './index.ts';

const SHIFT: DstPolicy = { overlap: 'first', gap: 'shift' };
const next = (s: CronSchedule, tz: string, t: number, dst: DstPolicy = SHIFT): number | null => nextFire(s, tz, t, dst);
const prev = (s: CronSchedule, tz: string, t: number, dst: DstPolicy = SHIFT): number | null => previousFire(s, tz, t, dst);

const sched = (expr: string): CronSchedule => {
  const r = parseCron(expr);
  assert.ok(r.ok, `parse ${expr}`);
  return r.schedule;
};
const utc = (y: number, mo: number, d: number, h = 0, mi = 0): number => Date.UTC(y, mo - 1, d, h, mi);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

test('parse: lists, ranges, steps, names, aliases', () => {
  const s = sched('*/20 0-2,22 1,15 JAN-MAR mon-fri');
  assert.deepEqual(s.minutes, [0, 20, 40]);
  assert.deepEqual(s.hours, [0, 1, 2, 22]);
  assert.deepEqual([...s.daysOfMonth], [1, 15]);
  assert.deepEqual([...s.months], [1, 2, 3]);
  assert.deepEqual([...s.daysOfWeek].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(sched('5/20 * * * *').minutes, [5, 25, 45]);
  assert.deepEqual(sched('10-30/10 * * * *').minutes, [10, 20, 30]);
  assert.deepEqual([...sched('* * * * 7').daysOfWeek], [0]);
  assert.deepEqual([...sched('* * * * 5-7').daysOfWeek].sort(), [0, 5, 6]);
  assert.equal(sched('* * * * *').daysOfWeek.size, 7);
  assert.deepEqual([...sched('0 0 * * SUN,sat').daysOfWeek].sort(), [0, 6]);
  assert.deepEqual(sched('  0   2 * * *  ').hours, [2]);
});

test('parse errors carry a key and parameters', () => {
  const bad = (expr: string): string => {
    const r = parseCron(expr);
    assert.equal(r.ok, false, expr);
    return r.ok ? '' : r.error.key;
  };
  assert.equal(bad('* * * *'), 'checks.cron.fields_count');
  assert.equal(bad('* * * * * *'), 'checks.cron.fields_count');
  assert.equal(bad(''), 'checks.cron.fields_count');
  assert.equal(bad('60 * * * *'), 'checks.cron.out_of_range');
  assert.equal(bad('* 24 * * *'), 'checks.cron.out_of_range');
  assert.equal(bad('* * 0 * *'), 'checks.cron.out_of_range');
  assert.equal(bad('* * * 13 *'), 'checks.cron.out_of_range');
  assert.equal(bad('* * * * 8'), 'checks.cron.out_of_range');
  assert.equal(bad('*/0 * * * *'), 'checks.cron.bad_step');
  assert.equal(bad('*/x * * * *'), 'checks.cron.bad_step');
  assert.equal(bad('30-10 * * * *'), 'checks.cron.bad_range');
  assert.equal(bad('foo * * * *'), 'checks.cron.bad_field');
  assert.equal(bad('1,,2 * * * *'), 'checks.cron.bad_field');
  assert.equal(bad('1-2-3 * * * *'), 'checks.cron.bad_field');
  assert.equal(bad('1/2/3 * * * *'), 'checks.cron.bad_field');
  assert.equal(bad('* * * foo *'), 'checks.cron.bad_field');
  assert.equal(bad(`${'0,'.repeat(300)}0 * * * *`), 'checks.cron.too_long');
  assert.equal(parseCron(`${'0,'.repeat(251)}00 * * * *`).ok, true); // exactly 512 characters
  assert.equal(bad(`${'0,'.repeat(252)}0 * * * *`), 'checks.cron.too_long'); // 513
  for (const v of [undefined, null, 5, {}, []]) {
    const p = parseCron(v as unknown as string);
    assert.equal(!p.ok && p.error.key, 'checks.cron.not_a_string');
  }
  const long = parseCron(`${'x'.repeat(400)} * * * *`);
  assert.equal(!long.ok && String(long.error.params['value']).length, 64);
  const r = parseCron('99 * * * *');
  assert.deepEqual(!r.ok && r.error.params, { field: 'minute', value: '99', min: 0, max: 59 });
});

test('next and previous fire in UTC', () => {
  const s = sched('*/15 * * * *');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 1, 12, 7))), '2026-12-01T12:15:00.000Z');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 1, 12, 15))), '2026-12-01T12:30:00.000Z');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 1, 12, 45) + 1)), '2026-12-01T13:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2026, 12, 1, 12, 15))), '2026-12-01T12:15:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2026, 12, 1, 12, 14))), '2026-12-01T12:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2026, 12, 1, 0, 1))), '2026-12-01T00:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2026, 12, 1, 0, 0) - 1)), '2026-11-30T23:45:00.000Z');
});

test('year, month and weekday rollovers', () => {
  assert.equal(iso(next(sched('0 0 1 1 *'), 'UTC', utc(2026, 1, 1))), '2027-01-01T00:00:00.000Z');
  assert.equal(iso(next(sched('0 9 * * mon-fri'), 'UTC', utc(2026, 12, 4, 10))), '2026-12-07T09:00:00.000Z');
  assert.equal(iso(prev(sched('0 9 * * mon-fri'), 'UTC', utc(2026, 12, 6, 12))), '2026-12-04T09:00:00.000Z');
  assert.equal(iso(next(sched('59 23 31 * *'), 'UTC', utc(2026, 12, 1))), '2026-12-31T23:59:00.000Z');
  assert.equal(iso(next(sched('0 0 31 * *'), 'UTC', utc(2026, 4, 1))), '2026-05-31T00:00:00.000Z');
});

test('day-of-month and day-of-week both restricted: either matches', () => {
  // 13 Dec 2026 is a Sunday; Fridays are 4, 11, 18 Dec
  const s = sched('0 0 13 * fri');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 1))), '2026-12-04T00:00:00.000Z');
  assert.equal(iso(next(s, 'UTC', utc(2026, 12, 11))), '2026-12-13T00:00:00.000Z');
  // only one restricted: both must match
  assert.equal(iso(next(sched('0 0 * * fri'), 'UTC', utc(2026, 12, 1))), '2026-12-04T00:00:00.000Z');
});

test('impossible dates terminate with null', () => {
  assert.equal(next(sched('0 0 31 2 *'), 'UTC', utc(2026, 1, 1)), null);
  assert.equal(next(sched('0 0 30 2 *'), 'UTC', utc(2026, 1, 1)), null);
  assert.equal(next(sched('0 0 31 4,6,9,11 *'), 'UTC', utc(2026, 1, 1)), null);
  assert.equal(prev(sched('0 0 31 2 *'), 'UTC', utc(2026, 1, 1)), null);
});

test('29 February is found across leap years, also over 2100', () => {
  const s = sched('0 0 29 2 *');
  assert.equal(iso(next(s, 'UTC', utc(2026, 1, 1))), '2028-02-29T00:00:00.000Z');
  assert.equal(iso(next(s, 'UTC', utc(2097, 1, 1))), '2104-02-29T00:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', utc(2027, 1, 1))), '2024-02-29T00:00:00.000Z');
});

test('time zones: fixed offsets and half-hour zones', () => {
  assert.equal(iso(next(sched('0 9 * * *'), 'Asia/Kolkata', utc(2026, 12, 1))), '2026-12-01T03:30:00.000Z');
  assert.equal(iso(next(sched('0 2 * * *'), 'Europe/Berlin', utc(2026, 12, 1, 1))), '2026-12-02T01:00:00.000Z');
  assert.equal(iso(next(sched('0 2 * * *'), 'Europe/Berlin', utc(2026, 12, 1, 0, 30))), '2026-12-01T01:00:00.000Z');
  assert.equal(isValidTimeZone('Europe/Moscow'), true);
  assert.equal(isValidTimeZone('Mars/Base'), false);
});

test('DST gap (shift): a wall time that does not exist fires later by the length of the jump', () => {
  // New York, 8 Mar 2026: 02:00 EST jumps to 03:00 EDT
  const daily = sched('30 2 * * *');
  const start = utc(2026, 3, 8, 5); // 00:00 EST
  assert.equal(iso(next(daily, 'America/New_York', start)), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
  assert.equal(iso(next(daily, 'America/New_York', utc(2026, 3, 8, 7, 30))), '2026-03-09T06:30:00.000Z'); // 02:30 EDT
  assert.equal(iso(prev(daily, 'America/New_York', utc(2026, 3, 8, 12))), '2026-03-08T07:30:00.000Z');
  assert.equal(iso(prev(daily, 'America/New_York', utc(2026, 3, 8, 7, 29))), '2026-03-07T07:30:00.000Z');
});

test('DST gap: an hourly job does not fire twice at the same instant', () => {
  const hourly = sched('30 * * * *');
  const fires: string[] = [];
  let t = utc(2026, 3, 8, 6, 0);
  for (let i = 0; i < 4; i++) {
    const n = next(hourly, 'America/New_York', t);
    assert.ok(n !== null);
    fires.push(iso(n) ?? '');
    t = n;
  }
  assert.deepEqual(fires, ['2026-03-08T06:30:00.000Z', '2026-03-08T07:30:00.000Z', '2026-03-08T08:30:00.000Z', '2026-03-08T09:30:00.000Z']);
});

test('DST overlap: a repeated wall time fires once, at its first occurrence', () => {
  // New York, 1 Nov 2026: 02:00 EDT goes back to 01:00 EST, 01:30 happens twice
  const daily = sched('30 1 * * *');
  assert.equal(iso(next(daily, 'America/New_York', utc(2026, 11, 1, 4))), '2026-11-01T05:30:00.000Z'); // 01:30 EDT
  assert.equal(iso(next(daily, 'America/New_York', utc(2026, 11, 1, 5, 30))), '2026-11-02T06:30:00.000Z'); // next day, EST
  assert.equal(iso(prev(daily, 'America/New_York', utc(2026, 11, 1, 7))), '2026-11-01T05:30:00.000Z');
});

test('DST in Europe uses its own dates', () => {
  // Berlin, 25 Oct 2026: 03:00 CEST back to 02:00 CET
  const s = sched('30 2 * * *');
  assert.equal(iso(next(s, 'Europe/Berlin', utc(2026, 10, 24, 23))), '2026-10-25T00:30:00.000Z'); // 02:30 CEST
  assert.equal(iso(next(s, 'Europe/Berlin', utc(2026, 10, 25, 0, 30))), '2026-10-26T01:30:00.000Z');
  // 29 Mar 2026: 02:00 CET jumps to 03:00 CEST
  assert.equal(iso(next(s, 'Europe/Berlin', utc(2026, 3, 28, 12))), '2026-03-29T01:30:00.000Z'); // 03:30 CEST
});

test('the instant itself is excluded by next and included by previous', () => {
  const s = sched('0 2 * * *');
  const t = utc(2026, 12, 1, 2);
  assert.equal(iso(next(s, 'UTC', t)), '2026-12-02T02:00:00.000Z');
  assert.equal(iso(prev(s, 'UTC', t)), '2026-12-01T02:00:00.000Z');
});
