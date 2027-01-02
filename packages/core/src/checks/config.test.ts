import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DstPolicy, HeartbeatConfig, HttpExpect, HttpOutcome, HttpRules, Validation } from './index.ts';
import {
  MAX_PATH_LENGTH,
  evaluateHttpResult,
  jitterMs,
  nextRunAt,
  validateHeartbeatConfig,
  validateHttpExpect,
  validateHttpPath,
  validateInterval,
  validateTimeout,
} from './index.ts';

const keys = (v: { ok: boolean; issues?: readonly { key: string }[] }): string[] => (v.issues ?? []).map((i) => i.key);
const SHIFT: DstPolicy = { overlap: 'first', gap: 'shift' };
const NOW = Date.UTC(2026, 11, 1);
const heartbeat = (config: HeartbeatConfig, dst: DstPolicy = SHIFT): Validation => validateHeartbeatConfig(config, dst, NOW);
const BOUNDS = { minMs: 1000, maxIntervalFraction: 0.9 };
const RULES: HttpRules = { statusForms: 'single_list_class', looseTextEquality: true, jsonPathWithoutEquals: 'exists', maxMsBound: 'inclusive' };

test('path starts with a slash', () => {
  assert.deepEqual(validateHttpPath('/health'), { ok: true });
  assert.deepEqual(validateHttpPath('/'), { ok: true });
  assert.deepEqual(validateHttpPath('/a/b?x=1&y=2'), { ok: true });
  assert.deepEqual(validateHttpPath('/%5Cevil.test'), { ok: true });
  assert.deepEqual(keys(validateHttpPath('health')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('https://evil.test/')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath(undefined as unknown as string)), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('//evil.test')), ['checks.config.path_double_slash']);
});

test('I-10: backslashes, control characters, whitespace and fragments are refused', () => {
  const bad = ['/\\evil.com', '/a\\b', '/a\tb', '/a b', '/a\r\nHost: x', '/a\u0000b', '/a\u007fb', '/a\u0085b', '/a b', '/a b', '/a#frag'];
  for (const p of bad) assert.deepEqual(keys(validateHttpPath(p)), ['checks.config.path_bad_characters'], JSON.stringify(p));
  assert.deepEqual(keys(validateHttpPath('//\\x')), ['checks.config.path_double_slash', 'checks.config.path_bad_characters']);
});

test('path length: the limit itself is allowed, one more is not', () => {
  assert.deepEqual(validateHttpPath('/' + 'a'.repeat(MAX_PATH_LENGTH - 1)), { ok: true });
  assert.deepEqual(keys(validateHttpPath('/' + 'a'.repeat(MAX_PATH_LENGTH))), ['checks.config.path_too_long']);
});

test('interval is at least 30 seconds', () => {
  assert.deepEqual(validateInterval(30), { ok: true });
  assert.deepEqual(validateInterval(31), { ok: true });
  assert.deepEqual(validateInterval(300), { ok: true });
  for (const v of [29, 0, -30, 30.5, NaN, Infinity]) assert.deepEqual(keys(validateInterval(v)), ['checks.config.interval_too_short'], String(v));
});

test('timeout is bounded relative to the interval (bounds are an explicit parameter)', () => {
  assert.deepEqual(validateTimeout(5000, 30, BOUNDS), { ok: true });
  assert.deepEqual(validateTimeout(1000, 30, BOUNDS), { ok: true });
  assert.deepEqual(validateTimeout(27_000, 30, BOUNDS), { ok: true });
  assert.deepEqual(keys(validateTimeout(27_001, 30, BOUNDS)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(999, 30, BOUNDS)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(30_000, 30, BOUNDS)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(5000.5, 30, BOUNDS)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(validateTimeout(50_000, 60, BOUNDS), { ok: true });
  assert.deepEqual(validateTimeout(500, 30, { minMs: 100, maxIntervalFraction: 0.5 }), { ok: true });
  assert.equal(validateTimeout(15_001, 30, { minMs: 100, maxIntervalFraction: 0.5 }).ok, false);
  assert.equal(validateTimeout(15_000, 30, { minMs: 100, maxIntervalFraction: 0.5 }).ok, true);
});

test('I-11: NaN and infinity never pass a numeric validator', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(validateTimeout(bad, 30, BOUNDS).ok, false, `timeout ${bad}`);
    assert.equal(validateTimeout(5000, bad, BOUNDS).ok, false, `interval ${bad}`);
    assert.equal(validateInterval(bad).ok, false, `interval ${bad}`);
    assert.equal(validateHttpExpect({ status: 200, max_ms: bad }, RULES).ok, false, `max_ms ${bad}`);
    assert.equal(validateHttpExpect({ status: bad }, RULES).ok, false, `status ${bad}`);
    assert.equal(heartbeat({ cron: '0 2 * * *', tz: 'UTC', grace_min: bad }).ok, false, `grace ${bad}`);
  }
  assert.throws(() => validateTimeout(5000, 30, { minMs: NaN, maxIntervalFraction: 0.9 }), RangeError);
  assert.throws(() => validateTimeout(5000, 30, { minMs: 1, maxIntervalFraction: NaN }), RangeError);
  assert.throws(() => validateTimeout(5000, 30, { minMs: 1, maxIntervalFraction: 1.5 }), RangeError);
  // a timeout is not judged against an interval below the minimum
  assert.equal(validateTimeout(1000, 10, { minMs: 100, maxIntervalFraction: 1 }).ok, false);
  assert.deepEqual(validateTimeout(30_000, 30, { minMs: 100, maxIntervalFraction: 1 }), { ok: true });
});

test('http expect validation', () => {
  assert.deepEqual(validateHttpExpect({ status: 200, json_path: '$.status', equals: 'ok', max_ms: 800 }, RULES), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: '2xx' }, RULES), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: [200, 204] }, RULES), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: 100 }, RULES), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: 599 }, RULES), { ok: true });
  assert.deepEqual(keys(validateHttpExpect({ status: 99 }, RULES)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 600 }, RULES)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: [] }, RULES)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: '6xx' }, RULES)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({} as unknown as HttpExpect, RULES)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, json_path: '$.a[' }, RULES)), ['checks.config.json_path_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, equals: 1 }, RULES)), ['checks.config.equals_without_json_path']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, max_ms: 0 }, RULES)), ['checks.config.max_ms_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, max_ms: 1.5 }, RULES)), ['checks.config.max_ms_invalid']);
  assert.deepEqual(validateHttpExpect({ status: 200, max_ms: 1 }, RULES), { ok: true });
});

test('Q-36 rules reach validation: single status form, json_path without equals', () => {
  const single: HttpRules = { ...RULES, statusForms: 'single' };
  assert.deepEqual(validateHttpExpect({ status: 200 }, single), { ok: true });
  assert.deepEqual(keys(validateHttpExpect({ status: [200] }, single)), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: '2xx' }, single)), ['checks.config.expect_status_invalid']);
  const reject: HttpRules = { ...RULES, jsonPathWithoutEquals: 'reject' };
  assert.deepEqual(keys(validateHttpExpect({ status: 200, json_path: '$.id' }, reject)), ['checks.config.equals_required']);
  assert.deepEqual(validateHttpExpect({ status: 200, json_path: '$.id', gte: 0, lte: 0 }, reject), { ok: true });
  for (const fields of [{ lte: 0 }, { json_path: '$', equals: false, gte: 1 }, { json_path: '$', gte: 3, lte: 2 }, { json_path: '$', gte: Infinity }]) {
    assert.equal(validateHttpExpect({ status: 200, ...fields }, RULES).ok, false);
  }
  assert.deepEqual(validateHttpExpect({ status: 200, json_path: '$.id' }, RULES), { ok: true });
});

test('heartbeat config validation', () => {
  assert.deepEqual(heartbeat({ cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 }), { ok: true });
  assert.deepEqual(heartbeat({ cron: '0 2 * * *', tz: 'UTC', grace_min: 0 }), { ok: true });
  assert.deepEqual(
    keys(heartbeat({ cron: '0 2 * *', tz: 'Mars/Base', grace_min: -1 })),
    ['checks.cron.fields_count', 'checks.config.time_zone_invalid', 'checks.config.grace_invalid'],
  );
  assert.deepEqual(keys(heartbeat({ cron: '0 0 31 2 *', tz: 'UTC', grace_min: 5 })), ['checks.cron.never_fires']);
  assert.deepEqual(heartbeat({ cron: '0 0 29 2 */7', tz: 'UTC', grace_min: 5 }), { ok: true });
  assert.deepEqual(
    keys(heartbeat({ cron: '0 2 * * *', tz: undefined as unknown as string, grace_min: 5 })),
    ['checks.config.time_zone_invalid'],
  );
  assert.deepEqual(keys(heartbeat({ cron: '0 2 * * *', tz: 'UTC', grace_min: 1.5 })), ['checks.config.grace_invalid']);
});

test('jitter golden values: the offsets must never change between releases', () => {
  assert.equal(jitterMs('0b6c1f0e-8d1a-4c52-9b7e-3f2a5d9c1e44', 30), 12654);
  assert.equal(jitterMs('check-1', 30), 15101);
  assert.equal(jitterMs('check-2', 30), 13414);
  assert.equal(jitterMs('check-1', 60), 29322);
  assert.equal(jitterMs('', 30), 29331);
  assert.equal(jitterMs('a', 300), 275147);
});

test('jitter is deterministic and inside the interval', () => {
  const id = '0b6c1f0e-8d1a-4c52-9b7e-3f2a5d9c1e44';
  assert.equal(jitterMs(id, 30), jitterMs(id, 30));
  for (let i = 0; i < 500; i++) {
    const j = jitterMs(`check-${i}`, 30);
    assert.ok(Number.isInteger(j) && j >= 0 && j < 30_000, String(j));
  }
  assert.notEqual(jitterMs(id, 30), jitterMs(id, 60));
  assert.throws(() => jitterMs(id, 0), RangeError);
  assert.throws(() => jitterMs(id, NaN), RangeError);
  assert.throws(() => jitterMs(id, -5), RangeError);
});

test('jitter is spread evenly even for near-identical ids', () => {
  const buckets = new Array<number>(10).fill(0);
  const n = 10_000;
  for (let i = 0; i < n; i++) {
    const j = jitterMs(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 30);
    const b = Math.floor(j / 3000);
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  for (const c of buckets) assert.ok(c > 850 && c < 1150, `bucket ${c}`);
});

test('the run grid is stable: same slot offset every interval, strictly after the given time', () => {
  const id = 'check-7';
  const offset = jitterMs(id, 30);
  const t = Date.UTC(2026, 11, 1, 12, 0, 7);
  const a = nextRunAt(id, 30, t);
  assert.ok(a > t && a - t <= 30_000);
  assert.equal(a % 30_000, offset);
  assert.equal(nextRunAt(id, 30, a), a + 30_000);
  assert.equal(nextRunAt(id, 30, a - 1), a);
  assert.equal(nextRunAt(id, 30, a), nextRunAt(id, 30, a + 29_999));
});

test('m-4: malformed JSON is reported, never thrown', () => {
  const expectOf = (v: unknown): string[] => keys(validateHttpExpect(v as HttpExpect, RULES));
  for (const v of [null, undefined, 5, 'x', [], true]) assert.deepEqual(expectOf(v), ['checks.config.expect_invalid'], JSON.stringify(v));
  for (const status of [null, {}, [null], [[200]], true, '', '200']) {
    assert.deepEqual(expectOf({ status }), ['checks.config.expect_status_invalid'], JSON.stringify(status));
  }
  for (const equals of [{}, [], { a: 1 }, NaN, Infinity]) {
    assert.deepEqual(expectOf({ status: 200, json_path: '$.a', equals }), ['checks.config.equals_invalid'], JSON.stringify(equals));
  }
  for (const equals of [null, false, true, 0, -1.5, '', 'ok']) {
    assert.deepEqual(validateHttpExpect({ status: 200, json_path: '$.a', equals }, RULES), { ok: true }, JSON.stringify(equals));
  }
  for (const json_path of [null, 5, {}, [], Object.create(null) as object, { toString: 1 }]) {
    const v = validateHttpExpect({ status: 200, json_path: json_path as never }, RULES);
    assert.deepEqual(v, { ok: false, issues: [{ key: 'checks.config.json_path_invalid', params: { path: null } }] });
  }
  const long = validateHttpExpect({ status: 200, json_path: `$.${'a'.repeat(5000)}` }, RULES);
  assert.equal(!long.ok && String(long.issues[0]?.params['path']).length, 256);
  assert.deepEqual(expectOf({ status: 200, max_ms: null }), ['checks.config.max_ms_invalid']);

  const beat = (v: unknown, ...dst: unknown[]): string[] => keys(validateHeartbeatConfig(v as HeartbeatConfig, (dst.length > 0 ? dst[0] : SHIFT) as DstPolicy, NOW));
  for (const v of [null, undefined, 5, 'x', []]) assert.deepEqual(beat(v), ['checks.config.heartbeat_invalid'], JSON.stringify(v));
  for (const cron of [undefined, null, 5, {}, ['0 2 * * *']]) assert.deepEqual(beat({ cron, tz: 'UTC', grace_min: 5 }), ['checks.cron.not_a_string']);
  assert.deepEqual(beat({}), ['checks.cron.not_a_string', 'checks.config.time_zone_invalid', 'checks.config.grace_invalid']);
  for (const dst of [undefined, null, {}, 'first', { overlap: 'first', gap: 'x' }]) {
    assert.deepEqual(beat({ cron: '0 2 * * *', tz: 'UTC', grace_min: 5 }, dst), ['checks.config.dst_policy_invalid'], JSON.stringify(dst));
  }
  assert.throws(() => validateHeartbeatConfig({ cron: '0 2 * * *', tz: 'UTC', grace_min: 5 }, SHIFT, NaN), RangeError);
  // a broken clock is reported whatever the config is
  assert.throws(() => validateHeartbeatConfig({ cron: '0 0 31 2 *', tz: 'UTC', grace_min: 5 }, SHIFT, NaN), RangeError);
  // a calendar that never matches is reported also when the zone or the policy is invalid
  assert.deepEqual(beat({ cron: '0 0 31 2 *', tz: 'x', grace_min: 5 }, null), ['checks.cron.never_fires', 'checks.config.time_zone_invalid', 'checks.config.dst_policy_invalid']);
});

test('m-4: an invalid stored expectation fails the check instead of throwing', () => {
  const response: HttpOutcome = { kind: 'response', status: 200, elapsedMs: 1, body: { valid: true, value: { a: {} } } };
  const stored = (v: unknown): HttpExpect => v as HttpExpect;
  for (const status of [null, undefined, {}]) assert.equal(evaluateHttpResult(stored({ status }), response, RULES).ok, false);
  assert.equal(evaluateHttpResult(stored({ status: 200, json_path: '$.a', equals: {} }), response, RULES).ok, false);
  assert.equal(evaluateHttpResult(stored({ status: null }), { kind: 'timeout', timeoutMs: 5 }, RULES).ok, false);
});

test('N-3: a schedule that never fires in its zone under its policy is rejected', () => {
  const ny = { cron: '* 2 8-14 3 */7', tz: 'America/New_York', grace_min: 5 };
  assert.deepEqual(keys(heartbeat(ny, { overlap: 'first', gap: 'skip' })), ['checks.cron.never_fires']);
  assert.deepEqual(keys(heartbeat(ny, { overlap: 'both', gap: 'skip' })), ['checks.cron.never_fires']);
  assert.deepEqual(heartbeat(ny, { overlap: 'first', gap: 'shift' }), { ok: true });
  assert.deepEqual(heartbeat(ny, { overlap: 'first', gap: 'gap_end' }), { ok: true });
  assert.deepEqual(heartbeat({ ...ny, tz: 'UTC' }, { overlap: 'first', gap: 'skip' }), { ok: true });
  // the zone is unknown: only the zone is reported
  assert.deepEqual(keys(heartbeat({ ...ny, tz: 'Mars/Base' }, { overlap: 'first', gap: 'skip' })), ['checks.config.time_zone_invalid']);
});
