import assert from 'node:assert/strict';
import { test } from 'node:test';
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
