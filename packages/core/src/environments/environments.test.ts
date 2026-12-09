import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRestorable, RESTORE_DAYS, RESTORE_MS, RESTORE_S, restorableUntil } from './index.ts';

const AT = Date.parse('2026-12-01T10:00:00.000Z');

test('the restore window is 30 days, in ms and in whole seconds', () => {
  assert.equal(RESTORE_DAYS, 30);
  assert.equal(RESTORE_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(RESTORE_S, 2_592_000);
  assert.ok(Number.isInteger(RESTORE_S));
});

test('isRestorable: inclusive at exactly archived_at + 30 days, refused one ms later', () => {
  assert.equal(isRestorable(AT, AT), true);
  assert.equal(isRestorable(AT, AT + RESTORE_MS - 1), true);
  assert.equal(isRestorable(AT, AT + RESTORE_MS), true);
  assert.equal(isRestorable(AT, AT + RESTORE_MS + 1), false);
});

test('isRestorable: an archive stamped ahead of the reading clock is still restorable', () => {
  assert.equal(isRestorable(AT + 5_000, AT), true);
});

test('isRestorable: a time that is not a finite number is never restorable', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(isRestorable(bad, AT), false);
    assert.equal(isRestorable(AT, bad), false);
  }
  // A caller that passes what a driver gave it unchecked (a string, undefined) is refused as well.
  assert.equal(isRestorable(String(AT) as unknown as number, AT), false);
  assert.equal(isRestorable(AT, undefined as unknown as number), false);
});

test('restorableUntil: archived_at + 30 days; a non-finite time throws', () => {
  assert.equal(restorableUntil(AT), AT + RESTORE_MS);
  assert.equal(new Date(restorableUntil(AT)).toISOString(), '2026-12-31T10:00:00.000Z');
  assert.throws(() => restorableUntil(Number.NaN), RangeError);
  assert.throws(() => restorableUntil(Number.POSITIVE_INFINITY), RangeError);
});
