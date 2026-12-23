import { describe, expect, it } from 'vitest';
import type { FailureCode } from './failure.ts';
import { CheckFailure, FAILURE_CODES, NOT_ABOUT_TARGET } from './failure.ts';
import type { OutcomeRules } from './result.ts';
import { DENIED_CODES, DENIED_OUTCOME, NEVER_ALERTS, failedRun, graver, readOutcomes, unknownLevel } from './result.ts';
import { ALL_OUTCOMES, OUTCOMES, QUIET_OUTCOMES as QUIET, STRICT } from './testing/rules.ts';

type Rule = Exclude<keyof OutcomeRules, 'denied'>;

/** What every code says. A new code has no entry here and does not compile. `denied`: always a failure (Q-59, T-422). */
const ABOUT: Readonly<Record<FailureCode, 'target' | 'caller' | 'denied' | Rule>> = {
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
      const fixed = about === 'target' || about === 'caller' || about === 'denied';
      const rules: OutcomeRules = fixed ? { ...QUIET, ...(outcome === 'fail' ? STRICT : {}) } : { ...OUTCOMES, [about]: outcome };
      const expected = about === 'target' || about === 'denied' ? 'fail' : about === 'caller' ? 'no_data' : outcome;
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

describe('a denial of the whole target always alerts (Q-59, owner 2026-12-23, T-422)', () => {
  it('the denial codes are exactly 401 and 403', () => expect([...DENIED_CODES].sort()).toEqual(['auth_failed', 'forbidden']));
  it.each(['auth_failed', 'forbidden'] as const)('%s fails under every rule set, also before the rules are read', (code) => {
    for (const rules of [...ALL_OUTCOMES, QUIET, null]) {
      const run = failedRun(new CheckFailure(code), performance.now(), rules);
      expect(run).toMatchObject({ outcome: 'fail', level: 'failed', error: { code, params: {} } });
    }
  });
  it('refused credentials in a part of the target fail as well; a 403 to a part follows partlyDenied', () => {
    for (const rules of [...ALL_OUTCOMES, QUIET]) {
      expect(unknownLevel('auth_failed', rules)).toBe('failed');
      expect(unknownLevel('forbidden', rules)).toBe(rules.partlyDenied === 'fail' ? 'failed' : 'no_data');
    }
  });
  it('the rules have no switch for it: absent or fail is read as fail, anything else is refused', () => {
    const base = { partlyDenied: 'no_data', addressRefused: 'no_data', partlyUnreachable: 'no_data', overLimit: 'no_data', unsupported: 'no_data' };
    expect(DENIED_OUTCOME).toBe('fail');
    expect(readOutcomes(base).denied).toBe('fail');
    expect(readOutcomes({ ...base, denied: 'fail' })).toEqual({ ...base, denied: 'fail' });
    for (const denied of ['no_data', 'x', null, 0, false, ['fail'], { fail: true }, 'FAIL', ' fail']) {
      expect(() => readOutcomes({ ...base, denied })).toThrow(CheckFailure);
      try {
        readOutcomes({ ...base, denied });
      } catch (error) {
        expect(error).toMatchObject({ code: 'options_invalid', params: { field: 'denied' } });
      }
    }
  });
});

describe('a condition that could not be judged', () => {
  it.each([
    ['forbidden', 'partlyDenied'],
    ['topic_forbidden', 'partlyDenied'],
    ['too_large', 'overLimit'],
    ['unsupported', 'unsupported'],
    ['address_refused', 'addressRefused'],
    ['connection_refused', 'partlyUnreachable'],
    ['coordinator_unavailable', 'partlyUnreachable'],
    ['bad_response', 'partlyUnreachable'],
    ['coordinator_error', 'partlyUnreachable'],
    ['coordinator_loading', 'partlyUnreachable'],
    ['groups_error', 'partlyUnreachable'],
    ['offset_error', 'partlyUnreachable'],
    ['offset_invalid', 'partlyUnreachable'],
    ['topic_unreadable', 'partlyUnreachable'],
    ['not_measured', 'partlyUnreachable'],
    ['statuses_missing', 'partlyUnreachable'],
    ['a reason nobody thought of', 'partlyUnreachable'],
    ['', 'partlyUnreachable'],
  ] as const)('%s follows %s', (reason, rule) => {
    expect(unknownLevel(reason, { ...OUTCOMES, [rule]: 'fail' })).toBe('failed');
    expect(unknownLevel(reason, { ...OUTCOMES, [rule]: 'no_data' })).toBe('no_data');
  });
  it('exactly these reasons are no data for ever; a new one needs a reason of its own', () => {
    expect([...NEVER_ALERTS].sort()).toEqual([
      'counter_reset',
      'cpu_set_changed',
      'device_error',
      'history_incomplete',
      'no_previous_sample',
      'offset_ahead',
      'offset_missing',
      'previous_sample_unusable',
    ]);
    for (const reason of NEVER_ALERTS) expect(unknownLevel(reason, STRICT)).toBe('no_data');
  });
  it('a list that expires again and again fails whatever the rules are', () => expect(unknownLevel('list_expired', OUTCOMES)).toBe('failed'));
});

describe('two attempts failed', () => {
  const pick = (a: FailureCode, b: FailureCode, rules: OutcomeRules) => graver(new CheckFailure(a), new CheckFailure(b), rules).code;
  const judging = FAILURE_CODES.filter((code) => ABOUT[code] === 'target');
  const other = FAILURE_CODES.filter((code) => ABOUT[code] !== 'target');
  it('one that judges the target wins over one that does not, in both orders, whatever the rules are', () => {
    for (const rules of [OUTCOMES, STRICT]) {
      for (const a of judging) for (const b of other) expect([pick(a, b, rules), pick(b, a, rules)]).toEqual([a, a]);
    }
  });
  it('among the others one that alerts wins, otherwise the first one', () => {
    const rules: OutcomeRules = { ...OUTCOMES, unsupported: 'fail' };
    expect([pick('too_large', 'unsupported', rules), pick('unsupported', 'too_large', rules)]).toEqual(['unsupported', 'unsupported']);
    expect([pick('too_large', 'config_invalid', rules), pick('config_invalid', 'too_large', rules)]).toEqual(['too_large', 'config_invalid']);
    expect([pick('timeout', 'tls_failed', rules), pick('tls_failed', 'timeout', rules)]).toEqual(['timeout', 'tls_failed']);
  });
  it('a denial always alerts, so it wins over a silent one in both orders, and an outage wins over it', () => {
    for (const denied of ['auth_failed', 'forbidden'] as const) {
      expect([pick('too_large', denied, QUIET), pick(denied, 'too_large', QUIET)]).toEqual([denied, denied]);
      expect([pick('timeout', denied, QUIET), pick(denied, 'timeout', QUIET)]).toEqual(['timeout', 'timeout']);
    }
  });
});
