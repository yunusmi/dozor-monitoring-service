import { describe, expect, it } from 'vitest';
import type { FailureCode } from './failure.ts';
import { CheckFailure, FAILURE_CODES, NOT_ABOUT_TARGET } from './failure.ts';
import type { OutcomeRules } from './result.ts';
import { failedRun, unknownLevel } from './result.ts';
import { OUTCOMES } from './testing/rules.ts';

/** What every code says. A new code has no entry here and does not compile. */
const ABOUT: Readonly<Record<FailureCode, 'target' | 'caller' | keyof OutcomeRules>> = {
  aborted: 'caller',
  address_refused: 'addressRefused',
  address_unavailable: 'target',
  auth_failed: 'denied',
  bad_response: 'target',
  config_invalid: 'caller',
  connection_closed: 'target',
  connection_refused: 'target',
  connect_failed: 'target',
  forbidden: 'denied',
  http_status: 'target',
  internal_error: 'target',
  list_expired: 'target',
  options_invalid: 'caller',
  plaintext_refused: 'caller',
  redirect_refused: 'target',
  secret_missing: 'caller',
  timeout: 'target',
  tls_failed: 'target',
  tls_verify_failed: 'target',
  too_large: 'overLimit',
  unreachable: 'target',
  unsupported: 'unsupported',
};

describe('every failure code is classified', () => {
  it('the list has every code once', () => expect([...FAILURE_CODES].sort()).toEqual(Object.keys(ABOUT).sort()));
  it('codes that do not judge the target', () => {
    const expected = FAILURE_CODES.filter((code) => !['target', 'denied', 'unsupported'].includes(ABOUT[code]));
    expect([...NOT_ABOUT_TARGET].sort()).toEqual([...expected].sort());
  });
  it.each(FAILURE_CODES)('%s', (code) => {
    const about = ABOUT[code];
    for (const outcome of ['fail', 'no_data'] as const) {
      const rules: OutcomeRules = about === 'target' || about === 'caller' ? OUTCOMES : { ...OUTCOMES, [about]: outcome };
      const expected = about === 'target' ? 'fail' : about === 'caller' ? 'no_data' : outcome;
      const run = failedRun(new CheckFailure(code), performance.now(), rules);
      expect(run).toMatchObject({ outcome: expected, level: expected === 'fail' ? 'failed' : 'no_data', error: { code } });
    }
  });
  it('an unknown error is in doubt, so it judges the target, and its text is not shown', () => {
    const run = failedRun(new TypeError('secret text'), performance.now(), OUTCOMES);
    expect(run).toMatchObject({ outcome: 'fail', error: { code: 'internal_error', params: {} } });
    expect(JSON.stringify(run)).not.toContain('secret');
  });
  it('as long as the rules are not read only the caller can be wrong', () => {
    expect(failedRun(new CheckFailure('options_invalid'), performance.now(), null).outcome).toBe('no_data');
  });
});

describe('a condition that could not be judged', () => {
  it.each([
    ['forbidden', 'partlyDenied'],
    ['topic_forbidden', 'partlyDenied'],
    ['too_large', 'overLimit'],
    ['unsupported', 'unsupported'],
    ['address_refused', 'addressRefused'],
    ['auth_failed', 'denied'],
    ['connection_refused', 'partlyUnreachable'],
    ['coordinator_unavailable', 'partlyUnreachable'],
    ['bad_response', 'partlyUnreachable'],
  ] as const)('%s follows %s', (reason, rule) => {
    expect(unknownLevel(reason, { ...OUTCOMES, [rule]: 'fail' })).toBe('failed');
    expect(unknownLevel(reason, { ...OUTCOMES, [rule]: 'no_data' })).toBe('no_data');
  });
  it('every other reason is missing data', () => {
    const all: OutcomeRules = { denied: 'fail', partlyDenied: 'fail', addressRefused: 'fail', partlyUnreachable: 'fail', overLimit: 'fail', unsupported: 'fail' };
    for (const reason of ['not_measured', 'no_previous_sample', 'offset_missing', 'coordinator_loading', '']) expect(unknownLevel(reason, all)).toBe('no_data');
  });
});
