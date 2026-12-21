// The pause of cloud runs when a domain confirmation ends, and the resume when a confirmation covers a paused check again (T-353, Q-123).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOUD_PAUSE_REASONS, planResumes, planRevokePauses } from './index.ts';
import type { LimitJudge, PauseCandidate, RevokeCoverage } from './index.ts';

// The judge of core config evaluateUnverifiedDomainLimits for an unconfirmed check, with the numbers of BUSINESS_LOGIC 12.
const judge =
  (minInterval = 300, max = 20): LimitJudge =>
  (interval, existing) =>
    Number.isFinite(interval) && interval > 0 && interval >= minInterval && existing < max;

const check = (id: string, hosts: readonly string[] | null, over: Partial<PauseCandidate> = {}): PauseCandidate => ({
  id,
  intervalS: 60,
  subject: true,
  cloud: true,
  paused: false,
  hosts,
  ...over,
});

const set = (...names: string[]) => (host: string): boolean => names.includes(host);
// shop.example.com was confirmed (example.com), it is not any more; other.example.org never was; ok.example.net still is.
const REVOKE: RevokeCoverage = { before: set('shop.example.com', 'api.example.com', 'ok.example.net'), after: set('ok.example.net') };

test('the only reason is domain_revoked', () => {
  assert.deepEqual([...CLOUD_PAUSE_REASONS], ['domain_revoked']);
});

test('an interval under the minimum is paused; one at the minimum keeps running within the count', () => {
  const checks = [check('fast', ['shop.example.com']), check('slow', ['shop.example.com'], { intervalS: 300 }), check('edge', ['api.example.com'], { intervalS: 299 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge()), ['fast', 'edge']);
});

test('the count: checks that ran unconfirmed already come first, then the newly unconfirmed ones oldest first up to the limit', () => {
  const already = [check('u1', ['other.example.org'], { intervalS: 600 }), check('u2', ['other.example.org'], { intervalS: 600 })];
  const newly = [1, 2, 3, 4].map((n) => check(`n${String(n)}`, ['shop.example.com'], { intervalS: 300 }));
  // limit 4: two already, two of the new ones fit (n1, n2), the rest is paused
  assert.deepEqual(planRevokePauses([...newly.slice(0, 2), ...already, ...newly.slice(2)], REVOKE, judge(300, 4)), ['n3', 'n4']);
  // exactly at the limit: the first new one is paused
  assert.deepEqual(planRevokePauses([...already, ...newly], REVOKE, judge(300, 2)), ['n1', 'n2', 'n3', 'n4']);
  // one below: one fits
  assert.deepEqual(planRevokePauses([...already, ...newly], REVOKE, judge(300, 3)), ['n2', 'n3', 'n4']);
});

test('a paused fast check takes no place in the count', () => {
  const checks = [check('fast', ['shop.example.com']), check('slow', ['api.example.com'], { intervalS: 900 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge(300, 1)), ['fast']);
});

test('checks the change does not touch are left alone', () => {
  const checks = [
    check('still-covered', ['ok.example.net']),
    check('never-covered', ['other.example.org']),
    check('no-hosts', []),
    check('not-subject', ['shop.example.com'], { subject: false }),
    check('paused-already', ['shop.example.com'], { paused: true }),
    check('unknown-service', null),
    check('mixed-before', ['shop.example.com', 'other.example.org']),
  ];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge()), []);
});

test('a check reaching a covered and a newly uncovered host is newly unconfirmed', () => {
  assert.deepEqual(planRevokePauses([check('both', ['ok.example.net', 'shop.example.com'])], REVOKE, judge()), ['both']);
});

test('only cloud runs can be paused: an agent-only check (agent checks not exempt) runs on and is counted', () => {
  const checks = [check('agent', ['shop.example.com'], { cloud: false }), check('cloud', ['shop.example.com'], { intervalS: 300 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge(300, 1)), ['cloud']);
});

test('a check its service is missing for counts as unconfirmed (fail closed)', () => {
  const checks = [check('gone', null), check('slow', ['shop.example.com'], { intervalS: 300 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge(300, 1)), ['slow']);
});

test('a malformed interval is never allowed: paused', () => {
  const checks = [check('nan', ['shop.example.com'], { intervalS: Number.NaN }), check('neg', ['shop.example.com'], { intervalS: -1 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, judge()), ['nan', 'neg']);
});

test('the judge sees the number of unconfirmed checks counted so far, never more', () => {
  const seen: number[] = [];
  const spy: LimitJudge = (interval, existing) => {
    seen.push(existing);
    return interval >= 300;
  };
  const checks = [check('u', ['other.example.org']), check('a', ['shop.example.com'], { intervalS: 300 }), check('b', ['shop.example.com']), check('c', ['shop.example.com'], { intervalS: 300 })];
  assert.deepEqual(planRevokePauses(checks, REVOKE, spy), ['b']);
  assert.deepEqual(seen, [1, 2, 2]);
});

test('resume: a paused check whose every host is covered now; not one with a host still uncovered', () => {
  const covered = set('shop.example.com', 'api.example.com');
  const paused = [
    check('back', ['shop.example.com'], { paused: true }),
    check('both-back', ['shop.example.com', 'api.example.com'], { paused: true }),
    check('half', ['shop.example.com', 'other.example.org'], { paused: true }),
    check('empty-host', [''], { paused: true }),
    check('unknown-service', null, { paused: true }),
    check('nothing-reached', [], { paused: true }),
    check('agent-only-now', ['other.example.org'], { paused: true, cloud: false }),
    check('not-subject-now', ['other.example.org'], { paused: true, subject: false }),
    check('running', ['shop.example.com']),
  ];
  assert.deepEqual(planResumes(paused, covered), ['back', 'both-back', 'nothing-reached', 'agent-only-now', 'not-subject-now']);
});
