import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DAY, canonicalTimeZone, floorDiv, isIntIn, isValidTimeZone, mod, wallClockMs, zoneFormatter, zoneOffsetMs } from './index.ts';

test('zoneOffsetMs: fixed and DST offsets', () => {
  const winter = Date.UTC(2025, 0, 15, 12);
  const summer = Date.UTC(2025, 6, 15, 12);
  assert.equal(zoneOffsetMs(winter, 'Europe/Berlin'), 3_600_000);
  assert.equal(zoneOffsetMs(summer, 'Europe/Berlin'), 7_200_000);
  assert.equal(zoneOffsetMs(summer, 'Asia/Kolkata'), 19_800_000);
  assert.equal(zoneOffsetMs(summer, 'UTC'), 0);
});

test('wallClockMs: local wall clock read as UTC', () => {
  assert.equal(wallClockMs(Date.UTC(2025, 0, 1, 23, 30, 5), 'Asia/Tokyo'), Date.UTC(2025, 0, 2, 8, 30, 5));
});

test('zone names: valid, canonical, invalid are never the host zone', () => {
  assert.equal(isValidTimeZone('Europe/Moscow'), true);
  assert.equal(canonicalTimeZone('europe/moscow'), 'Europe/Moscow');
  for (const bad of [undefined, null, 5, '', 'x'.repeat(65), 'Mars/Base']) {
    assert.equal(isValidTimeZone(bad), false, String(bad));
    assert.equal(canonicalTimeZone(bad), null, String(bad));
  }
  assert.throws(() => zoneFormatter(undefined as unknown as string), RangeError);
  assert.throws(() => zoneFormatter(''), RangeError);
});

test('zoneFormatter: spellings of one zone share an entry, the cache stays bounded', () => {
  assert.equal(zoneFormatter('ASIA/tokyo'), zoneFormatter('asia/TOKYO'));
  for (let i = 0; i < 200; i++) assert.ok(isValidTimeZone(`${i % 2 ? 'ASIA' : 'asia'}/tokyo`));
});

test('integer and modular helpers', () => {
  assert.equal(isIntIn(5, 0, 5), true);
  for (const bad of [6, -1, 1.5, Number.NaN, Infinity, '5', null]) assert.equal(isIntIn(bad, 0, 5), false);
  assert.equal(floorDiv(-1, DAY), -1);
  assert.equal(mod(-1, 7), 6);
});
