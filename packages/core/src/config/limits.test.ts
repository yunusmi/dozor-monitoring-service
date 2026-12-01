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
