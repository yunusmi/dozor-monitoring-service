import { test } from 'node:test';
import assert from 'node:assert/strict';
import { THRESHOLD_METRICS, evaluateSsl, evaluateThreshold, sslDaysLeft, thresholdDirection, validateThresholds } from './index.ts';
import type { ThresholdMetric } from './index.ts';

test('greater-or-equal metrics: boundaries', () => {
  const t = { warning: 80, critical: 95 };
  assert.equal(evaluateThreshold('disk', 79.99, t), 'ok');
  assert.equal(evaluateThreshold('disk', 80, t), 'warning');
  assert.equal(evaluateThreshold('disk', 94.99, t), 'warning');
  assert.equal(evaluateThreshold('disk', 95, t), 'critical');
  assert.equal(evaluateThreshold('disk', 100, t), 'critical');
});

test('every metric except ssl_days is "greater or equal"', () => {
  assert.equal(THRESHOLD_METRICS.length, 8);
  for (const m of THRESHOLD_METRICS) {
    assert.equal(thresholdDirection(m), m === 'ssl_days' ? 'below' : 'at_least', m);
    if (m !== 'ssl_days') assert.equal(evaluateThreshold(m, 10, { warning: 10, critical: 20 }), 'warning', m);
  }
});

test('ssl days: "less than", inverted', () => {
  const t = { warning: 14, critical: 3 };
  assert.equal(evaluateThreshold('ssl_days', 14, t), 'ok');
  assert.equal(evaluateThreshold('ssl_days', 13, t), 'warning');
  assert.equal(evaluateThreshold('ssl_days', 3, t), 'warning');
  assert.equal(evaluateThreshold('ssl_days', 2, t), 'critical');
  assert.equal(evaluateThreshold('ssl_days', -5, t), 'critical');
});

test('critical may be absent: only warning is reported', () => {
  const t = { warning: 90, critical: null };
  assert.equal(evaluateThreshold('cpu', 89, t), 'ok');
  assert.equal(evaluateThreshold('cpu', 100, t), 'warning');
});

test('a value that is not a number gives no_data', () => {
  for (const v of [NaN, Infinity, -Infinity]) assert.equal(evaluateThreshold('cpu', v, { warning: 1, critical: 2 }), 'no_data');
});

test('validation: critical must be stricter; equal is not stricter', () => {
  const opt = { criticalOptional: false };
  assert.deepEqual(validateThresholds('disk', { warning: 80, critical: 95 }, opt), { ok: true });
  for (const [w, c] of [[80, 80], [80, 70]] as const) {
    const r = validateThresholds('disk', { warning: w, critical: c }, opt);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.issues[0]?.key, 'checks.thresholds.critical_not_stricter');
  }
});

test('validation inverted for ssl_days', () => {
  const opt = { criticalOptional: false };
  assert.deepEqual(validateThresholds('ssl_days', { warning: 14, critical: 3 }, opt), { ok: true });
  assert.equal(validateThresholds('ssl_days', { warning: 3, critical: 14 }, opt).ok, false);
  assert.equal(validateThresholds('ssl_days', { warning: 3, critical: 3 }, opt).ok, false);
});

test('Q-08: a missing critical is accepted or refused by the parameter', () => {
  const t = { warning: 90, critical: null };
  assert.deepEqual(validateThresholds('cpu', t, { criticalOptional: true }), { ok: true });
  const r = validateThresholds('cpu', t, { criticalOptional: false });
  assert.equal(!r.ok && r.issues[0]?.key, 'checks.thresholds.critical_required');
});

test('validation: ranges and non-finite numbers', () => {
  const opt = { criticalOptional: true };
  assert.equal(validateThresholds('memory', { warning: 101, critical: null }, opt).ok, false);
  assert.equal(validateThresholds('memory', { warning: -1, critical: null }, opt).ok, false);
  assert.equal(validateThresholds('queue', { warning: 1000, critical: 5000 }, opt).ok, true);
  assert.equal(validateThresholds('queue', { warning: NaN, critical: null }, opt).ok, false);
  const both = validateThresholds('disk', { warning: -1, critical: 200 }, opt);
  assert.equal(!both.ok && both.issues.length, 2);
  const metrics: ThresholdMetric[] = ['lag', 'p95', 'errors_5xx'];
  for (const m of metrics) assert.equal(validateThresholds(m, { warning: 5, critical: 10 }, opt).ok, true);
});

test('ssl days left from valid_to and now', () => {
  const now = Date.UTC(2026, 11, 1, 12);
  assert.equal(sslDaysLeft(Date.UTC(2026, 11, 15, 12), now), 14);
  assert.equal(sslDaysLeft(Date.UTC(2026, 11, 15, 11, 59, 59), now), 13);
  assert.equal(sslDaysLeft(now, now), 0);
  assert.equal(sslDaysLeft(now - 1, now), -1);
  assert.equal(sslDaysLeft(Date.UTC(2026, 10, 30, 12), now), -1);
});

test('ssl evaluation combines days and the inverted thresholds', () => {
  const now = Date.UTC(2026, 11, 1);
  const t = { warning: 14, critical: 3 };
  assert.deepEqual(evaluateSsl(now + 20 * 86_400_000, now, t), { daysLeft: 20, level: 'ok' });
  assert.deepEqual(evaluateSsl(now + 10 * 86_400_000, now, t), { daysLeft: 10, level: 'warning' });
  assert.deepEqual(evaluateSsl(now + 2.5 * 86_400_000, now, t), { daysLeft: 2, level: 'critical' });
  assert.equal(evaluateSsl(now - 1, now, t).level, 'critical');
});

test('a NaN threshold is no_data, never ok', () => {
  assert.equal(evaluateThreshold('cpu', 50, { warning: NaN, critical: null }), 'no_data');
  assert.equal(evaluateThreshold('cpu', 50, { warning: 10, critical: NaN }), 'no_data');
  assert.equal(evaluateThreshold('ssl_days', 5, { warning: 14, critical: NaN }), 'no_data');
});

test('threshold range edges: 0 and 100 are valid for percents, just outside is not', () => {
  const opt = { criticalOptional: true };
  assert.deepEqual(validateThresholds('disk', { warning: 0, critical: 100 }, opt), { ok: true });
  assert.deepEqual(validateThresholds('cpu', { warning: 100, critical: null }, opt), { ok: true });
  assert.equal(validateThresholds('memory', { warning: 50, critical: 100.0001 }, opt).ok, false);
  assert.equal(validateThresholds('memory', { warning: -0.0001, critical: null }, opt).ok, false);
  assert.deepEqual(validateThresholds('queue', { warning: 1_000_000, critical: 2_000_000 }, opt), { ok: true });
  assert.deepEqual(validateThresholds('ssl_days', { warning: 14, critical: 0 }, opt), { ok: true });
  assert.equal(validateThresholds('ssl_days', { warning: 14, critical: -1 }, opt).ok, false);
  assert.equal(validateThresholds('p95', { warning: Infinity, critical: null }, opt).ok, false);
  assert.equal(validateThresholds('lag', { warning: 1, critical: NaN }, opt).ok, false);
});
