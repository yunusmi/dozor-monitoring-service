import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeValue, evaluateHttpResult, evaluateJsonPath, parseJsonPath, lookupJsonPath } from './index.ts';
import type { HttpOutcome, HttpRules } from './index.ts';

const RULES: HttpRules = { statusForms: 'single_list_class', looseTextEquality: true, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' };
const evalHttp = (e: Parameters<typeof evaluateHttpResult>[0], o: HttpOutcome, r: HttpRules = RULES) => evaluateHttpResult(e, o, r);

const response = (status: number, value: unknown, elapsedMs = 100): HttpOutcome => ({
  kind: 'response',
  status,
  elapsedMs,
  body: { valid: true, value },
});

test('inclusive numeric bounds accept decimal strings only and distinguish missing values', () => {
  const limits = { status: 200, json_path: '$.n', gte: -1, lte: 1000 };
  for (const n of [-1, 0, '42', '4.2', '1e3']) assert.equal(evalHttp(limits, response(200, { n })).ok, true);
  for (const n of [null, '', ' ', 'NaN', NaN, '0xff', '1e999', true, [], {}]) {
    assert.equal(evalHttp(limits, response(200, { n })).error?.key, 'checks.http.json_path_not_number');
  }
  for (const n of [-2, 1001]) assert.equal(evalHttp(limits, response(200, { n })).error?.key, 'checks.http.json_path_out_of_range');
  assert.equal(evalHttp(limits, response(200, {})).error?.key, 'checks.http.json_path_missing');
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

test('json_path never reaches the prototype or accessors', () => {
  assert.deepEqual(evaluateJsonPath({}, '$.constructor'), { found: false });
  assert.deepEqual(evaluateJsonPath({}, '$.__proto__'), { found: false });
  assert.deepEqual(evaluateJsonPath({}, "$['prototype']"), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: [] }, '$.a.constructor.name'), { found: false });
  assert.deepEqual(evaluateJsonPath({}, '$.toString'), { found: false });
  assert.deepEqual(lookupJsonPath([1, 2], ['length']), { found: false });
  assert.deepEqual(lookupJsonPath('abc', ['length']), { found: false });
  const withAccessor = Object.defineProperty({}, 'x', { get: () => 'secret', enumerable: true });
  assert.deepEqual(lookupJsonPath(withAccessor, ['x']), { found: false });
});

test('keys like constructor, prototype and __proto__ are readable when the body really has them', () => {
  const body: unknown = JSON.parse('{"constructor": "c", "prototype": 2, "__proto__": {"x": 3}, "a": {"constructor": {"ok": true}}}');
  assert.deepEqual(evaluateJsonPath(body, '$.constructor'), { found: true, value: 'c' });
  assert.deepEqual(evaluateJsonPath(body, '$.prototype'), { found: true, value: 2 });
  assert.deepEqual(evaluateJsonPath(body, '$.__proto__.x'), { found: true, value: 3 });
  assert.deepEqual(evaluateJsonPath(body, '$.a.constructor.ok'), { found: true, value: true });
  // and the check works on a customer document with such a key
  const r = evalHttp({ status: 200, json_path: '$.constructor', equals: 'c' }, response(200, body));
  assert.equal(r.ok, true);
  assert.equal(({} as Record<string, unknown>)['x'], undefined); // reading did not pollute Object.prototype
});

test('json_path indexes have no leading zeros', () => {
  for (const p of ['$.a[01]', '$.a[00]', '$.a[007]']) assert.equal(parseJsonPath(p), null, p);
  assert.deepEqual(parseJsonPath('$.a[0]'), ['a', 0]);
  assert.deepEqual(parseJsonPath('$.a[10]'), ['a', 10]);
  assert.equal(parseJsonPath('$.a[1234567890]'), null);
});

test('I-9: a deeply nested or huge body neither throws nor is serialized', () => {
  let deep: unknown = { leaf: 1 };
  for (let i = 0; i < 3000; i++) deep = { n: deep };
  const r = evalHttp({ status: 200, json_path: '$.n', equals: 'x' }, response(200, deep));
  assert.equal(r.ok, false);
  assert.equal(r.conditions[1]?.actual, '[object]');
  const deepArray: unknown[] = [];
  let cur = deepArray;
  for (let i = 0; i < 100_000; i++) {
    const inner: unknown[] = [];
    cur.push(inner);
    cur = inner;
  }
  assert.equal(evalHttp({ status: 200, json_path: '$[0]', equals: 'x' }, response(200, deepArray)).conditions[1]?.actual, '[array of 1]');
  // a 50 MB string is cut before it is quoted, and the cost does not depend on its size
  const huge = 'a'.repeat(50 * 1024 * 1024);
  const started = performance.now();
  const big = evalHttp({ status: 200, json_path: '$.v', equals: 'x' }, response(200, { v: huge }));
  assert.ok(performance.now() - started < 500);
  assert.ok((big.conditions[1]?.actual as string).length <= 205);
  assert.equal(describeValue(huge).length <= 205, true);
  const bigExpected = evalHttp({ status: 200, json_path: '$.v', equals: huge }, response(200, { v: 'a' }));
  assert.ok((bigExpected.conditions[1]?.expected as string).length <= 205);
  assert.equal(describeValue({ a: 1 }), '[object]');
  assert.equal(describeValue([1, 2]), '[array of 2]');
  assert.equal(describeValue(null), 'null');
  assert.equal(describeValue(12), '12');
  assert.equal(describeValue('x'), '"x"');
});

test('json_path: missing keys, out of range, wrong container', () => {
  assert.deepEqual(evaluateJsonPath({ a: [1] }, '$.a[1]'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: 1 }, '$.a.b'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: [1] }, '$.a.x'), { found: false });
  assert.deepEqual(evaluateJsonPath({ a: null }, '$.a'), { found: true, value: null });
  assert.equal(evaluateJsonPath({}, 'nope'), null);
});

test('all conditions hold: ok with per-condition results', () => {
  const r = evalHttp(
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
  const r = evalHttp({ status: 200, json_path: '$.status', equals: 'ok' }, response(503, { status: 'ok' }));
  assert.equal(r.ok, false);
  assert.equal(r.error?.text, 'HTTP 503');
  assert.equal(r.conditions[0]?.ok, false);
  assert.equal(r.conditions[1]?.ok, true);
});

test('each single failing condition fails the check', () => {
  const expect = { status: 200, json_path: '$.status', equals: 'ok', max_ms: 500 } as const;
  const badBody = evalHttp(expect, response(200, { status: 'degraded' }));
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error?.key, 'checks.http.json_path_mismatch');
  assert.equal(badBody.error?.text, null);
  const slow = evalHttp(expect, response(200, { status: 'ok' }, 501));
  assert.equal(slow.ok, false);
  assert.equal(slow.error?.key, 'checks.http.too_slow');
  assert.equal(evalHttp(expect, response(200, { status: 'ok' }, 500)).ok, true);
});

test('the status error wins over later conditions', () => {
  const r = evalHttp({ status: 200, json_path: '$.x', equals: 1, max_ms: 1 }, response(500, {}, 99));
  assert.equal(r.error?.text, 'HTTP 500');
  assert.deepEqual(r.conditions.map((c) => c.ok), [false, false, false]);
});

test('timeout and network errors use the literal texts and leave conditions unevaluated', () => {
  const t = evalHttp({ status: 200, max_ms: 100 }, { kind: 'timeout', timeoutMs: 5000 });
  assert.equal(t.ok, false);
  assert.equal(t.error?.text, 'timeout 5000 ms');
  assert.deepEqual(t.conditions.map((c) => c.ok), [null, null]);
  const n = evalHttp({ status: 200 }, { kind: 'network_error', code: 'ECONNREFUSED' });
  assert.equal(n.error?.text, 'ECONNREFUSED');
  assert.equal(evalHttp({ status: 200 }, { kind: 'network_error', code: null }).error?.text, null);
});

test('status forms: list and Nxx class', () => {
  assert.equal(evalHttp({ status: [200, 204] }, response(204, null)).ok, true);
  assert.equal(evalHttp({ status: [200, 204] }, response(201, null)).ok, false);
  assert.equal(evalHttp({ status: '2xx' }, response(299, null)).ok, true);
  assert.equal(evalHttp({ status: '2xx' }, response(301, null)).ok, false);
  assert.equal(evalHttp({ status: '9xx' }, response(900, null)).ok, false);
});

test('json_path without equals only requires the value to exist', () => {
  assert.equal(evalHttp({ status: 200, json_path: '$.id' }, response(200, { id: 0 })).ok, true);
  const missing = evalHttp({ status: 200, json_path: '$.id' }, response(200, {}));
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.key, 'checks.http.json_path_missing');
});

test('equals compares scalars strictly, except text from forms against numbers and booleans', () => {
  const check = (equals: string | number | boolean | null, value: unknown): boolean =>
    evalHttp({ status: 200, json_path: '$.v', equals }, response(200, { v: value })).ok;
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
  const notJson = evalHttp(
    { status: 200, json_path: '$.a', equals: 1 },
    { kind: 'response', status: 200, elapsedMs: 1, body: { valid: false } },
  );
  assert.equal(notJson.ok, false);
  assert.equal(notJson.error?.key, 'checks.http.body_not_json');
  const badPath = evalHttp({ status: 200, json_path: '$.a[' }, response(200, {}));
  assert.equal(badPath.ok, false);
  assert.equal(badPath.error?.key, 'checks.http.json_path_invalid');
});

test('long actual values are truncated for display', () => {
  const r = evalHttp({ status: 200, json_path: '$.v', equals: 'x' }, response(200, { v: 'y'.repeat(1000) }));
  assert.ok((r.conditions[1]?.actual as string).length < 210);
});

test('Q-36 rules: status forms', () => {
  const single: HttpRules = { ...RULES, statusForms: 'single' };
  assert.equal(evalHttp({ status: 200 }, response(200, null), single).ok, true);
  assert.equal(evalHttp({ status: [200, 204] }, response(200, null), single).ok, false);
  assert.equal(evalHttp({ status: '2xx' }, response(200, null), single).ok, false);
  assert.equal(evalHttp({ status: [200, 204] }, response(200, null)).ok, true);
});

test('Q-36 rules: loose text equality', () => {
  const strict: HttpRules = { ...RULES, looseTextEquality: false };
  assert.equal(evalHttp({ status: 200, json_path: '$.v', equals: '1' }, response(200, { v: 1 }), strict).ok, false);
  assert.equal(evalHttp({ status: 200, json_path: '$.v', equals: 'true' }, response(200, { v: true }), strict).ok, false);
  assert.equal(evalHttp({ status: 200, json_path: '$.v', equals: '1' }, response(200, { v: 1 })).ok, true);
  assert.equal(evalHttp({ status: 200, json_path: '$.v', equals: 1 }, response(200, { v: 1 }), strict).ok, true);
});

test('Q-36 rules: json_path without equals', () => {
  const reject: HttpRules = { ...RULES, jsonPathWithoutEquals: 'reject' };
  const r = evalHttp({ status: 200, json_path: '$.id' }, response(200, { id: 1 }), reject);
  assert.equal(r.ok, false);
  assert.equal(r.error?.key, 'checks.http.equals_missing');
  assert.equal(evalHttp({ status: 200, json_path: '$.id' }, response(200, { id: 1 })).ok, true);
});

test('Q-36 rules: max_ms inclusive or strict', () => {
  const strict: HttpRules = { ...RULES, maxMsBound: 'strict' };
  assert.equal(evalHttp({ status: 200, max_ms: 500 }, response(200, null, 500), strict).ok, false);
  assert.equal(evalHttp({ status: 200, max_ms: 500 }, response(200, null, 499), strict).ok, true);
  assert.equal(evalHttp({ status: 200, max_ms: 500 }, response(200, null, 500)).ok, true);
  assert.equal(evalHttp({ status: 200, max_ms: 500 }, response(200, null, 501)).ok, false);
});
