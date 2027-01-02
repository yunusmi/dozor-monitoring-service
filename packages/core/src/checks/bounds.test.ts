import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparisonText, localizedComparison, missingComparison, supportsJsonBounds } from './index.ts';

test('numeric comparisons start at the first capable stable agent', () => {
  for (const v of ['0.0.0', '0.1.0', '0.1.0+source', '0.1.1-rc.2', '1.0', '1.0.0-01', '01.2.3', 'unknown']) {
    assert.equal(supportsJsonBounds(v), false, v);
  }
  for (const v of ['0.1.1', '0.1.1+source', '0.1.10', '0.2.0-rc.1', '1.0.0']) assert.equal(supportsJsonBounds(v), true, v);
});

test('buffered successes must prove the current comparison', () => {
  const config = { expect: { gte: 0 } };
  assert.equal(missingComparison(config, null), true);
  assert.equal(missingComparison(config, { assertions: [{ name: 'json_path', ok: true, expected: null }] }), true);
  assert.equal(missingComparison(config, { assertions: [{ name: 'json_path', ok: true, expected: '>= 0' }] }), false);
  assert.equal(missingComparison({ expect: { equals: 0 } }, null), false);
});

test('numeric incident text in both languages', () => {
  const text = comparisonText('checks.http.json_path_out_of_range', '"0"', { status: 200, gte: 1 });
  assert.equal(text, 'значение 0, ожидалось не меньше 1');
  assert.equal(localizedComparison('Orders: ' + String(text), 'en'), 'Orders: value 0, expected at least 1');
  assert.equal(localizedComparison('значение 57, ожидалось не больше 50', 'en'), 'value 57, expected at most 50');
  assert.equal(localizedComparison('поле JSON отсутствует', 'en'), 'JSON field is missing');
  assert.equal(localizedComparison('значение JSON не является числом', 'en'), 'JSON value is not a number');
});
