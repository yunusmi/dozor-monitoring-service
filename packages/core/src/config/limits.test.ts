import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateUnverifiedDomainLimits } from './index.ts';

// Numbers are chosen by the test: the product values are the open question Q-06.
const limits = { minIntervalSeconds: 300, maxChecksPerCompany: 20 };

test('verified domains are not limited', () => {
  const d = evaluateUnverifiedDomainLimits(limits, { domainVerified: true, existingUnverifiedChecks: 999, intervalSeconds: 1 });
  assert.deepEqual(d, { allowed: true, violations: [] });
});

test('unverified: within limits is allowed (boundaries)', () => {
  assert.equal(evaluateUnverifiedDomainLimits(limits, { domainVerified: false, existingUnverifiedChecks: 19, intervalSeconds: 300 }).allowed, true);
});

test('unverified: interval too short', () => {
  const d = evaluateUnverifiedDomainLimits(limits, { domainVerified: false, existingUnverifiedChecks: 0, intervalSeconds: 299 });
  assert.deepEqual(d.violations, [{ code: 'interval_too_short', minIntervalSeconds: 300, intervalSeconds: 299 }]);
  assert.equal(d.allowed, false);
});

test('unverified: check count reached', () => {
  const d = evaluateUnverifiedDomainLimits(limits, { domainVerified: false, existingUnverifiedChecks: 20, intervalSeconds: 300 });
  assert.deepEqual(d.violations, [{ code: 'check_limit_reached', maxChecksPerCompany: 20, existingUnverifiedChecks: 20 }]);
});

test('both violations are reported; limits are parameters', () => {
  const d = evaluateUnverifiedDomainLimits({ minIntervalSeconds: 0, maxChecksPerCompany: 0 }, { domainVerified: false, existingUnverifiedChecks: 0, intervalSeconds: 0 });
  assert.equal(d.violations.length, 1);
  const both = evaluateUnverifiedDomainLimits(limits, { domainVerified: false, existingUnverifiedChecks: 30, intervalSeconds: 5 });
  assert.equal(both.violations.length, 2);
});

test('invalid limits throw', () => {
  assert.throws(() => evaluateUnverifiedDomainLimits({ minIntervalSeconds: -1, maxChecksPerCompany: 1 }, { domainVerified: false, existingUnverifiedChecks: 0, intervalSeconds: 1 }), RangeError);
  assert.throws(() => evaluateUnverifiedDomainLimits({ minIntervalSeconds: NaN, maxChecksPerCompany: 1 }, { domainVerified: false, existingUnverifiedChecks: 0, intervalSeconds: 1 }), RangeError);
});

test('I9: invalid request numbers are denied, also for a verified domain', () => {
  for (const intervalSeconds of [NaN, -1, 0, Infinity, '300' as unknown as number]) {
    for (const domainVerified of [true, false]) {
      const d = evaluateUnverifiedDomainLimits(limits, { domainVerified, existingUnverifiedChecks: 0, intervalSeconds });
      assert.equal(d.allowed, false, String(intervalSeconds));
      assert.deepEqual(d.violations, [{ code: 'request_invalid', field: 'intervalSeconds' }]);
    }
  }
  for (const existingUnverifiedChecks of [NaN, -1, 1.5, Infinity]) {
    const d = evaluateUnverifiedDomainLimits(limits, { domainVerified: false, existingUnverifiedChecks, intervalSeconds: 300 });
    assert.deepEqual(d, { allowed: false, violations: [{ code: 'request_invalid', field: 'existingUnverifiedChecks' }] });
  }
});

test('a verified flag that is not exactly true does not free the domain', () => {
  const d = evaluateUnverifiedDomainLimits(limits, { domainVerified: 'yes' as unknown as boolean, existingUnverifiedChecks: 20, intervalSeconds: 300 });
  assert.equal(d.allowed, false);
});

test('an infinite minimum interval is a bad limit', () => {
  assert.throws(() => evaluateUnverifiedDomainLimits({ minIntervalSeconds: Infinity, maxChecksPerCompany: 1 }, { domainVerified: false, existingUnverifiedChecks: 0, intervalSeconds: 1 }), RangeError);
});
