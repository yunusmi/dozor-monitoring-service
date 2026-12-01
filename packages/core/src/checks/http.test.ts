import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHttpResult, evaluateJsonPath, parseJsonPath, lookupJsonPath } from './index.ts';
import type { HttpOutcome } from './index.ts';

const response = (status: number, value: unknown, elapsedMs = 100): HttpOutcome => ({
  kind: 'response',
  status,
  elapsedMs,
  body: { valid: true, value },
});

test('json_path: dots, indexes, quotes and the body.status spelling', () => {
  assert.deepEqual(parseJsonPath('$.a.b[0]'), ['a', 'b', 0]);
  assert.deepEqual(parseJsonPath('body.status'), ['status']);
  assert.deepEqual(parseJsonPath("$['a-b'][2].c"), ['a-b', 2, 'c']);
  assert.deepEqual(parseJsonPath('$'), []);
  assert.deepEqual(parseJsonPath('body'), []);
  assert.deepEqual(evaluateJsonPath({ a: { b: [5, 6] } }, '$.a.b[1]'), { found: true, value: 6 });
  assert.deepEqual(evaluateJsonPath({ status: 'ok' }, 'body.status'), { found: true, value: 'ok' });
});

test('json_path rejects malformed paths and other syntax (no filters, wildcards, eval)', () => {
  for (const p of ['', 'status', '$.', '$..a', '$.a[', '$.a[-1]', '$.a[*]', '$[?(@.x)]', '$.a b', 'bodyx.a', '$.a[1e3]', '$.(1+1)']) {
    assert.equal(parseJsonPath(p), null, p);
  }
  assert.equal(parseJsonPath('$' + '.a'.repeat(33)), null);
  assert.equal(parseJsonPath('$.' + 'a'.repeat(300)), null);
});

test('json_path never reaches the prototype', () => {
  for (const p of ['$.__proto__', '$.constructor.name', "$['__proto__']", '$.a.prototype', 'body.constructor']) {
    assert.equal(parseJsonPath(p), null, p);
  }
  assert.deepEqual(lookupJsonPath({}, ['toString']), { found: false });
  assert.deepEqual(lookupJsonPath({}, ['__proto__']), { found: false });
  assert.deepEqual(lookupJsonPath([1, 2], ['length']), { found: false });
  assert.deepEqual(lookupJsonPath('abc', ['length']), { found: false });
  assert.deepEqual(lookupJsonPath(JSON.parse('{"__proto__": 1}'), ['__proto__']), { found: false });
});

test('json_path: missing keys, out of range, wrong container', () => {
  assert.deepEqual(evaluateJsonPath({ a: [1] }, '$.a[1]'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: 1 }, '$.a.b'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: [1] }, '$.a.x'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: null }, '$.a'), { found: true, value: null });
  assert.equal(evaluateJsonPath({}, 'nope'), null);
});

test('all conditions hold: ok with per-condition results', () => {
  const r = evaluateHttpResult(
    { status: 200, json_path: '$.status', equals: 'ok', max_ms: 500 },
    response(200, { status: 'ok' }, 120),
  );
  assert.equal(r.ok, true);
  assert.equal(r.error, null);
  assert.deepEqual(r.conditions, [
    { kind: 'status', ok: true, expected: '200', actual: 200 },
    { kind: 'json_path', ok: true, expected: '"ok"', actual: '"ok"' },
    { kind: 'max_ms', ok: true, expected: 500, actual: 120 },
  ]);
});

test('wrong status: error text HTTP 503, other conditions still reported', () => {
  const r = evaluateHttpResult({ status: 200, json_path: '$.status', equals: 'ok' }, response(503, { status: 'ok' }));
  assert.equal(r.ok, false);
  assert.equal(r.error?.text, 'HTTP 503');
  assert.equal(r.conditions[0]?.ok, false);
  assert.equal(r.conditions[1]?.ok, true);
});

test('each single failing condition fails the check', () => {
  const expect = { status: 200, json_path: '$.status', equals: 'ok', max_ms: 500 } as const;
  const badBody = evaluateHttpResult(expect, response(200, { status: 'degraded' }));
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error?.key, 'checks.http.json_path_mismatch');
  assert.equal(badBody.error?.text, null);
  const slow = evaluateHttpResult(expect, response(200, { status: 'ok' }, 501));
  assert.equal(slow.ok, false);
  assert.equal(slow.error?.key, 'checks.http.too_slow');
  assert.equal(evaluateHttpResult(expect, response(200, { status: 'ok' }, 500)).ok, true);
});

test('the status error wins over later conditions', () => {
  const r = evaluateHttpResult({ status: 200, json_path: '$.x', equals: 1, max_ms: 1 }, response(500, {}, 99));
  assert.equal(r.error?.text, 'HTTP 500');
  assert.deepEqual(r.conditions.map((c) => c.ok), [false, false, false]);
});

test('timeout and network errors use the literal texts and leave conditions unevaluated', () => {
  const t = evaluateHttpResult({ status: 200, max_ms: 100 }, { kind: 'timeout', timeoutMs: 5000 });
  assert.equal(t.ok, false);
  assert.equal(t.error?.text, 'timeout 5000 ms');
  assert.deepEqual(t.conditions.map((c) => c.ok), [null, null]);
  const n = evaluateHttpResult({ status: 200 }, { kind: 'network_error', code: 'ECONNREFUSED' });
  assert.equal(n.error?.text, 'ECONNREFUSED');
  assert.equal(evaluateHttpResult({ status: 200 }, { kind: 'network_error', code: null }).error?.text, null);
});

test('status forms: list and Nxx class', () => {
  assert.equal(evaluateHttpResult({ status: [200, 204] }, response(204, null)).ok, true);
  assert.equal(evaluateHttpResult({ status: [200, 204] }, response(201, null)).ok, false);
  assert.equal(evaluateHttpResult({ status: '2xx' }, response(299, null)).ok, true);
  assert.equal(evaluateHttpResult({ status: '2xx' }, response(301, null)).ok, false);
  assert.equal(evaluateHttpResult({ status: '9xx' }, response(900, null)).ok, false);
});

test('json_path without equals only requires the value to exist', () => {
  assert.equal(evaluateHttpResult({ status: 200, json_path: '$.id' }, response(200, { id: 0 })).ok, true);
  const missing = evaluateHttpResult({ status: 200, json_path: '$.id' }, response(200, {}));
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.key, 'checks.http.json_path_missing');
});

test('equals compares scalars strictly, except text from forms against numbers and booleans', () => {
  const check = (equals: string | number | boolean | null, value: unknown): boolean =>
    evaluateHttpResult({ status: 200, json_path: '$.v', equals }, response(200, { v: value })).ok;
  assert.equal(check('ok', 'ok'), true);
  assert.equal(check('1', 1), true);
  assert.equal(check('true', true), true);
  assert.equal(check(1, '1'), false);
  assert.equal(check(null, null), true);
  assert.equal(check('null', null), false);
  assert.equal(check('x', { x: 1 }), false);
  assert.equal(check(0, false), false);
});

test('body that is not JSON or a bad path fails the json_path condition', () => {
  const notJson = evaluateHttpResult(
    { status: 200, json_path: '$.a', equals: 1 },
    { kind: 'response', status: 200, elapsedMs: 1, body: { valid: false } },
  );
  assert.equal(notJson.ok, false);
  assert.equal(notJson.error?.key, 'checks.http.body_not_json');
  const badPath = evaluateHttpResult({ status: 200, json_path: '$.__proto__' }, response(200, {}));
  assert.equal(badPath.ok, false);
  assert.equal(badPath.error?.key, 'checks.http.json_path_invalid');
});

test('long actual values are truncated for display', () => {
  const r = evaluateHttpResult({ status: 200, json_path: '$.v', equals: 'x' }, response(200, { v: 'y'.repeat(1000) }));
  assert.ok((r.conditions[1]?.actual as string).length < 210);
});
