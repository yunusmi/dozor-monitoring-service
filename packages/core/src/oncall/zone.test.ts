import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidTimeZone, localToUtc } from './index.ts';
import { OnCallError } from './errors.ts';
import { zoneOffsetMs, zoneView } from './time.ts';

test('a Kelvin-sign spelling of a zone stays invalid, cold or cached', () => {
  const kelvin = 'Asia/To\u212Ayo';
  assert.equal(isValidTimeZone(kelvin), false);
  assert.ok(isValidTimeZone('Asia/Tokyo'));
  assert.equal(isValidTimeZone(kelvin), false);
  assert.equal(zoneOffsetMs(0, 'Asia/Tokyo'), 9 * 3_600_000);
  assert.throws(() => localToUtc(0, 0, kelvin), OnCallError);
});

// Coverage, not a regression test of a known bug: the zone view at every change of clocks, one millisecond either side, cold and warm.
test('a zone view agrees with the zone one millisecond before, at and after each transition', () => {
  const HOUR_MS = 3_600_000;
  const cases: [string, number, number][] = [
    ['Europe/Berlin', Date.UTC(2026, 2, 28), Date.UTC(2026, 2, 31)],
    ['Europe/Berlin', Date.UTC(2026, 9, 24), Date.UTC(2026, 9, 27)],
    ['Australia/Lord_Howe', Date.UTC(2026, 3, 3), Date.UTC(2026, 3, 7)],
    ['Australia/Lord_Howe', Date.UTC(2026, 9, 3), Date.UTC(2026, 9, 6)],
    ['America/St_Johns', Date.UTC(2006, 9, 27), Date.UTC(2006, 10, 1)],
    ['Pacific/Apia', Date.UTC(2011, 11, 28), Date.UTC(2012, 0, 2)],
    ['America/New_York', Date.UTC(2026, 2, 7), Date.UTC(2026, 2, 10)],
  ];
  for (const [name, from, to] of cases) {
    const found: number[] = [];
    for (let t = from; t < to; t += HOUR_MS) {
      if (zoneOffsetMs(t, name) === zoneOffsetMs(t + HOUR_MS, name)) continue;
      // the first instant whose offset is the new one
      let lo = t;
      let hi = t + HOUR_MS;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (zoneOffsetMs(mid, name) === zoneOffsetMs(lo, name)) lo = mid;
        else hi = mid;
      }
      found.push(hi);
    }
    assert.ok(found.length > 0, `${name} has a transition in the range`);
    const warm = zoneView(name);
    for (const edge of found) {
      assert.notEqual(zoneOffsetMs(edge - 1, name), zoneOffsetMs(edge, name));
      for (const t of [edge - 1, edge, edge + 1]) {
        assert.equal(zoneView(name).offsetAt(t), zoneOffsetMs(t, name), `${name} cold ${t - edge}`);
        assert.equal(warm.offsetAt(t), zoneOffsetMs(t, name), `${name} warm ${t - edge}`);
      }
      // the day before and after, asked in the other order
      for (const t of [edge + 1, edge - 1, edge]) assert.equal(warm.offsetAt(t), zoneOffsetMs(t, name));
    }
  }
});
