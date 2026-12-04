import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zoneOffsetMs } from '../time/index.ts';
import { localTime, startOfLocalDay } from './day.ts';

test('localTime: non-UTC zones, half-hour offset, DST day', () => {
  assert.deepEqual(localTime(Date.UTC(2024, 0, 1, 20, 30), 'Asia/Kolkata'), { day: '2024-01-02', hour: 2, minute: 0, minuteOfDay: 120 });
  assert.equal(localTime(Date.UTC(2024, 5, 1, 0, 0), 'America/New_York').day, '2024-05-31');
  // US spring forward 2024-03-10: 07:00Z is 03:00 EDT, 06:59Z is 01:59 EST
  assert.equal(localTime(Date.UTC(2024, 2, 10, 6, 59), 'America/New_York').minuteOfDay, 119);
  assert.equal(localTime(Date.UTC(2024, 2, 10, 7, 0), 'America/New_York').minuteOfDay, 180);
  assert.equal(startOfLocalDay('2024-03-11', 'America/New_York'), Date.UTC(2024, 2, 11, 4, 0));
  assert.equal(localTime(Date.UTC(2024, 0, 1, 0, 0), 'UTC').hour, 0);
  assert.throws(() => localTime(0, 'Nope/Zone'), RangeError);
});

test('localTime: New York fall-back overlap 2024-11-03 reads 01:30 twice', () => {
  assert.equal(localTime(Date.UTC(2024, 10, 3, 5, 30), 'America/New_York').minuteOfDay, 90);
  assert.equal(localTime(Date.UTC(2024, 10, 3, 6, 30), 'America/New_York').minuteOfDay, 90);
});

test('localTime: pre-1970 instant', () => {
  assert.deepEqual(localTime(Date.UTC(1969, 11, 31, 23, 59), 'UTC'), { day: '1969-12-31', hour: 23, minute: 59, minuteOfDay: 1439 });
  assert.equal(localTime(Date.UTC(1969, 11, 31, 23, 59), 'Asia/Tokyo').day, '1970-01-01');
});

test('localTime: America/St_Johns negative half-hour offset', () => {
  // January: NST UTC-03:30
  assert.deepEqual(localTime(Date.UTC(2024, 0, 1, 2, 0), 'America/St_Johns'), { day: '2023-12-31', hour: 22, minute: 30, minuteOfDay: 1350 });
  // July: NDT UTC-02:30
  assert.equal(localTime(Date.UTC(2024, 6, 1, 2, 0), 'America/St_Johns').minuteOfDay, 1410);
});

test('localTime and zoneOffsetMs: year 50 is not read as 1950', () => {
  const t = new Date(0);
  t.setUTCFullYear(50, 5, 15);
  t.setUTCHours(12, 0, 0, 0);
  const ms = t.getTime();
  assert.equal(localTime(ms, 'UTC').day, '0050-06-15');
  assert.equal(zoneOffsetMs(ms, 'UTC'), 0);
  assert.equal(localTime(ms, 'Asia/Tokyo').day.slice(0, 4), '0050');
});
