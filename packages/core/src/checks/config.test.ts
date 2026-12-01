import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  jitterMs,
  nextRunAt,
  validateHeartbeatConfig,
  validateHttpExpect,
  validateHttpPath,
  validateInterval,
  validateTimeout,
} from './index.ts';

const keys = (v: { ok: boolean; issues?: readonly { key: string }[] }): string[] => (v.issues ?? []).map((i) => i.key);

test('path starts with a slash', () => {
  assert.deepEqual(validateHttpPath('/health'), { ok: true });
  assert.deepEqual(validateHttpPath('/'), { ok: true });
  assert.deepEqual(validateHttpPath('/a/b?x=1&y=2'), { ok: true });
  assert.deepEqual(keys(validateHttpPath('health')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('https://evil.test/')), ['checks.config.path_must_start_with_slash']);
  assert.deepEqual(keys(validateHttpPath('//evil.test')), ['checks.config.path_double_slash']);
  assert.deepEqual(keys(validateHttpPath('/a b')), ['checks.config.path_bad_characters']);
  assert.deepEqual(keys(validateHttpPath('/a\r\nHost: x')), ['checks.config.path_bad_characters']);
  assert.deepEqual(keys(validateHttpPath('/a#frag')), ['checks.config.path_bad_characters']);
  assert.deepEqual(keys(validateHttpPath('/' + 'a'.repeat(2048))), ['checks.config.path_too_long']);
});

test('interval is at least 30 seconds', () => {
  assert.deepEqual(validateInterval(30), { ok: true });
  assert.deepEqual(validateInterval(300), { ok: true });
  for (const v of [29, 0, -30, 30.5, NaN]) assert.deepEqual(keys(validateInterval(v)), ['checks.config.interval_too_short'], String(v));
});

test('timeout is bounded relative to the interval', () => {
  assert.deepEqual(validateTimeout(5000, 30), { ok: true });
  assert.deepEqual(validateTimeout(1000, 30), { ok: true });
  assert.deepEqual(validateTimeout(27_000, 30), { ok: true });
  assert.deepEqual(keys(validateTimeout(27_001, 30)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(999, 30)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(30_000, 30)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(keys(validateTimeout(5000.5, 30)), ['checks.config.timeout_out_of_bounds']);
  assert.deepEqual(validateTimeout(50_000, 60), { ok: true });
});

test('timeout bounds are replaceable', () => {
  assert.deepEqual(validateTimeout(500, 30, { minMs: 100, maxIntervalFraction: 0.5 }), { ok: true });
  assert.equal(validateTimeout(16_000, 30, { minMs: 100, maxIntervalFraction: 0.5 }).ok, false);
});

test('http expect validation', () => {
  assert.deepEqual(validateHttpExpect({ status: 200, json_path: '$.status', equals: 'ok', max_ms: 800 }), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: '2xx' }), { ok: true });
  assert.deepEqual(validateHttpExpect({ status: [200, 204] }), { ok: true });
  assert.deepEqual(keys(validateHttpExpect({ status: 99 })), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 600 })), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: [] })), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: '6xx' })), ['checks.config.expect_status_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, json_path: '$.__proto__' })), ['checks.config.json_path_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, equals: 1 })), ['checks.config.equals_without_json_path']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, max_ms: 0 })), ['checks.config.max_ms_invalid']);
  assert.deepEqual(keys(validateHttpExpect({ status: 200, max_ms: 1.5 })), ['checks.config.max_ms_invalid']);
});

test('heartbeat config validation', () => {
  assert.deepEqual(validateHeartbeatConfig({ cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 }), { ok: true });
  assert.deepEqual(validateHeartbeatConfig({ cron: '0 2 * * *', tz: 'UTC', grace_min: 0 }), { ok: true });
  assert.deepEqual(
    keys(validateHeartbeatConfig({ cron: '0 2 * *', tz: 'Mars/Base', grace_min: -1 })),
    ['checks.cron.fields_count', 'checks.config.time_zone_invalid', 'checks.config.grace_invalid'],
  );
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
