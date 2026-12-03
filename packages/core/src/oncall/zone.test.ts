import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidTimeZone, localToUtc } from './index.ts';
import { zoneOffsetMs } from './time.ts';

test('a Kelvin-sign spelling of a zone stays invalid, cold or cached', () => {
  const kelvin = 'Asia/ToKyo';
  assert.equal(isValidTimeZone(kelvin), false);
  assert.ok(isValidTimeZone('Asia/Tokyo'));
  assert.equal(isValidTimeZone(kelvin), false);
  assert.equal(zoneOffsetMs(0, 'Asia/Tokyo'), 9 * 3_600_000);
  assert.throws(() => localToUtc(0, 0, kelvin));
});
