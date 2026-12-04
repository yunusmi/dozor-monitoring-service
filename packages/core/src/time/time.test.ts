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

test('zoneFormatter: spellings of one zone share an entry', () => {
  assert.equal(zoneFormatter('ASIA/tokyo'), zoneFormatter('asia/TOKYO'));
});

test('zoneFormatter: only ASCII names, the Kelvin sign is not a k even when the real zone is cached', () => {
  const kelvin = 'Asia/To\u212Ayo';
  assert.equal(isValidTimeZone(kelvin), false);
  assert.ok(isValidTimeZone('Asia/Tokyo'));
  assert.equal(isValidTimeZone(kelvin), false);
  assert.equal(canonicalTimeZone(kelvin), null);
  assert.throws(() => zoneFormatter(kelvin), RangeError);
  assert.equal(isValidTimeZone('Asia/Tokyo '), false);
});

test('zoneFormatter: the cache is bounded (LRU, 128) and results stay correct across evictions', () => {
  const zones = Intl.supportedValuesOf('timeZone');
  assert.ok(zones.length > 200);
  // the offsets of the first 300 zones (more than the cache holds, so it evicts while they are computed): the oracle of the last loop
  const summer = Date.UTC(2025, 6, 15, 12);
  const before = zones.slice(0, 300).map((z) => zoneOffsetMs(summer, z));
  const Original = Intl.DateTimeFormat;
  let created = 0;
  const Counting = new Proxy(Original, {
    construct(target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      created++;
      return new target(...args);
    },
  });
  Object.defineProperty(Intl, 'DateTimeFormat', { value: Counting, configurable: true, writable: true });
  try {
    for (const z of zones.slice(0, 129)) zoneFormatter(z);
    assert.equal(created, 129);
    created = 0;
    for (const z of zones.slice(1, 129)) zoneFormatter(z);
    assert.equal(created, 0, 'the 128 newest are cached');
    zoneFormatter(zones[0] as string);
    assert.equal(created, 1, 'the oldest was evicted');
    // a hit refreshes: the entry touched last survives one more insertion
    created = 0;
    zoneFormatter(zones[2] as string);
    zoneFormatter(zones[200] as string);
    zoneFormatter(zones[2] as string);
    assert.equal(created, 1);
  } finally {
    Object.defineProperty(Intl, 'DateTimeFormat', { value: Original, configurable: true, writable: true });
  }
  // after the evictions every zone still has the offset it had before them
  zones.slice(0, 300).forEach((z, i) => assert.equal(zoneOffsetMs(summer, z), before[i], z));
  assert.equal(zoneOffsetMs(summer, 'Europe/Berlin'), 7_200_000);
});

test('integer and modular helpers', () => {
  assert.equal(isIntIn(5, 0, 5), true);
  for (const bad of [6, -1, 1.5, Number.NaN, Infinity, '5', null]) assert.equal(isIntIn(bad, 0, 5), false);
  assert.equal(floorDiv(-1, DAY), -1);
  assert.equal(mod(-1, 7), 6);
});
