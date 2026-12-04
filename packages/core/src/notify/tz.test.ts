import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidTimeZone, offsetMs } from './index.ts';

test('a Kelvin-sign spelling of a zone stays invalid, cold or cached', () => {
  const kelvin = 'Asia/To\u212Ayo';
  assert.equal(isValidTimeZone(kelvin), false);
  assert.ok(isValidTimeZone('Asia/Tokyo'));
  assert.equal(isValidTimeZone(kelvin), false);
  assert.equal(offsetMs(0, 'Asia/Tokyo'), 9 * 3_600_000);
  assert.throws(() => offsetMs(0, kelvin), RangeError);
});
