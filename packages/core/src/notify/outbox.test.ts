import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SPEC_OUTBOX_POLICY, applyAttempt, backoffMs, decideSend, isExpired, validateOutboxPolicy } from './index.ts';
import type { AttemptOutcome, OutboxMessage, OutboxPolicy, SendDecision } from './index.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SKEW = MIN;
const P: OutboxPolicy = { ...SPEC_OUTBOX_POLICY, clockSkewMs: SKEW, maxWaitMs: 2 * DAY };
const T = Date.parse('2026-06-01T12:00:00Z');
const msg = (o: Partial<OutboxMessage> = {}): OutboxMessage => ({
  status: 'pending', attempts: 0, createdAtMs: T, nextRetryAtMs: null, lastAttemptAtMs: null, retryDelayMs: null, ...o,
});
/** A row after a failed attempt at `last`. */
const failedAt = (last: number, attempts: number, o: Partial<OutboxMessage> = {}): OutboxMessage =>
  msg({ attempts, lastAttemptAtMs: last, retryDelayMs: backoffMs(attempts, 30_000), nextRetryAtMs: last + backoffMs(attempts, 30_000), ...o });
const bad = (v: unknown): number => v as number;
const FAIL: AttemptOutcome = { kind: 'failure', retryable: true };
const send = { action: 'send', problems: [] } as const;
const wait = (untilMs: number, store: boolean, ...problems: string[]) => ({ action: 'wait', untilMs, store: store ? { nextRetryAtMs: untilMs } : null, problems });
const GARBAGE: readonly unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 9e15, 1e300, undefined, '5', {}, [], true, new Date(T)];

describe('outbox: spec', () => {
  it('backoff is 30s * 2^(n-1)', () => {
    assert.deepEqual([1, 2, 3, 4].map((n) => backoffMs(n, 30_000)), [30_000, 60_000, 120_000, 240_000]);
    assert.throws(() => backoffMs(0, 30_000), RangeError);
    assert.throws(() => backoffMs(1.5, 30_000), RangeError);
    assert.ok(Number.isFinite(backoffMs(5000, 30_000)));
  });
  it('sends a fresh message, waits before the retry time, exactly at the retry time it sends', () => {
    assert.deepEqual(decideSend(msg(), T + 1000, P), send);
    const row = failedAt(T, 1);
    assert.deepEqual(decideSend(row, T + 1000, P), wait(T + 30_000, false));
    assert.deepEqual(decideSend(row, T + 29_999, P), wait(T + 30_000, false));
    assert.deepEqual(decideSend(row, T + 30_000, P), send);
  });
  it('expires only when older than the expiry', () => {
    assert.equal(isExpired(0, 60 * MIN, P), false);
    assert.equal(isExpired(0, 60 * MIN + 1, P), true);
    assert.equal(isExpired(Number.NaN, 0, P), true);
    assert.equal(isExpired(0, Number.NaN, P), true);
    assert.deepEqual(decideSend(msg(), T + HOUR, P), send);
    assert.deepEqual(decideSend(msg(), T + HOUR + 1, P), { action: 'expire', problems: [] });
  });
  it('final messages are skipped and not changed', () => {
    for (const status of ['sent', 'failed', 'expired'] as const) {
      const row = failedAt(T, 2, { status });
      assert.deepEqual(decideSend(row, T, P), { action: 'skip', reason: 'final', problems: [] });
      assert.deepEqual(applyAttempt(row, { kind: 'success' }, T + 5, P), {
        status, attempts: 2, nextRetryAtMs: T + 60_000, lastAttemptAtMs: T, retryDelayMs: 60_000, reason: 'already_final', problems: [],
      });
    }
  });
  it('success -> sent; failure -> pending with the time and the length of the wait', () => {
    assert.deepEqual(applyAttempt(msg(), { kind: 'success' }, T + 5, P), {
      status: 'sent', attempts: 1, nextRetryAtMs: null, lastAttemptAtMs: T + 5, retryDelayMs: null, reason: 'sent', problems: [],
    });
    assert.deepEqual(applyAttempt(msg(), FAIL, T + 1000, P), {
      status: 'pending', attempts: 1, nextRetryAtMs: T + 31_000, lastAttemptAtMs: T + 1000, retryDelayMs: 30_000, reason: 'retry', problems: [],
    });
    assert.equal(applyAttempt(failedAt(T, 1), FAIL, T + 40_000, P).nextRetryAtMs, T + 100_000);
  });
  it('the attempt limit is a parameter, in the transition and in the decision', () => {
    assert.equal(applyAttempt(failedAt(T, 4), FAIL, T, P).status, 'failed');
    assert.equal(applyAttempt(failedAt(T, 4), FAIL, T, { ...P, maxAttempts: 9 }).status, 'pending');
    assert.equal(applyAttempt(failedAt(T, 1), FAIL, T, { ...P, maxAttempts: 2 }).reason, 'attempts_exhausted');
    const exhausted = { action: 'fail', reason: 'attempts_exhausted', problems: [] } as const;
    assert.deepEqual(decideSend(failedAt(T, 5), T + HOUR, P), exhausted);
    assert.deepEqual(decideSend(failedAt(T, 4), T + 240_000, P), send);
    assert.deepEqual(decideSend(failedAt(T, 2), T, { ...P, maxAttempts: 2 }), exhausted);
  });
  it('a non-retryable failure fails at once', () => {
    assert.equal(applyAttempt(msg(), { kind: 'failure', retryable: false }, T, P).reason, 'not_retryable');
  });
  it('a retry that falls after the expiry expires the message; exactly at the expiry it is kept', () => {
    const at = (ms: number) => applyAttempt(failedAt(T, 3), FAIL, T + ms, P);
    assert.equal(at(56 * MIN).reason, 'retry'); // + 4 min backoff = 60 min
    assert.equal(at(56 * MIN + 1).reason, 'expired_before_retry');
    assert.equal(at(56 * MIN + 1).status, 'expired');
  });
  it('I9: a delayed step does not age while it waits; expiry counts from the due time', () => {
    const m = msg({ dueAtMs: T + 10 * MIN });
    assert.deepEqual(decideSend(m, T + 5 * MIN, P), wait(T + 10 * MIN, true));
    assert.deepEqual(decideSend(m, T + 69 * MIN, P), send);
    assert.deepEqual(decideSend(m, T + 70 * MIN, P), send);
    assert.deepEqual(decideSend(m, T + 70 * MIN + 1, P), { action: 'expire', problems: [] });
    assert.deepEqual(decideSend(msg(), T + 69 * MIN, P), { action: 'expire', problems: [] });
    const late = (ms: number) => applyAttempt(failedAt(T, 3, { dueAtMs: T + 30 * MIN }), FAIL, T + ms, P).status;
    assert.equal(late(85 * MIN), 'pending');
    assert.equal(late(89 * MIN), 'expired');
  });
  it('a due time of null or before the creation means "due at creation"', () => {
    for (const dueAtMs of [null, undefined, T, T - DAY]) {
      const row = dueAtMs === undefined ? msg() : msg({ dueAtMs });
      assert.deepEqual(decideSend(row, T, P), send, String(dueAtMs));
      assert.deepEqual(decideSend(row, T + HOUR, P), send);
      assert.equal(decideSend(row, T + HOUR + 1, P).action, 'expire');
    }
  });
  it('a retry-after of the remote side (Telegram 429) is respected', () => {
    const f = (retryAfterMs: unknown) => applyAttempt(msg(), { kind: 'failure', retryable: true, retryAfterMs: bad(retryAfterMs) }, T, P);
    assert.deepEqual([f(600_000).nextRetryAtMs, f(600_000).retryDelayMs], [T + 600_000, 600_000]);
    assert.equal(f(1000).nextRetryAtMs, T + 30_000); // the backoff is the floor
    assert.equal(f(45_000.2).retryDelayMs, 45_001); // whole milliseconds, never earlier than asked
    assert.equal(f(2 * HOUR).status, 'expired');
    assert.equal(f(HOUR).status, 'pending');
    for (const v of [undefined, null, 0]) assert.deepEqual([f(v).retryDelayMs, f(v).problems], [30_000, []], String(v));
    for (const v of [Number.NaN, -5, Number.POSITIVE_INFINITY, '60000', {}]) {
      assert.deepEqual([f(v).status, f(v).retryDelayMs, f(v).problems], ['pending', 30_000, ['outbox.invalid_retry_after']], JSON.stringify(v));
    }
  });
});

// ---- the simulated worker: real time goes on, its clock may jump ----

interface Jump { readonly stage: number; readonly by: number }
interface RunResult {
  readonly row: OutboxMessage;
  /** How it ended without being sent, or the final status. */
  readonly end: string;
  readonly looks: number;
  readonly realMs: number;
  /** Real time of every attempt. */
  readonly attemptsAt: readonly number[];
  readonly problems: ReadonlySet<string>;
}

/**
 * Looks at the row at every untilMs until an end is reached. A stage is one point between two actions of the worker
 * (before a look, between the decision and the result), so a jump can hit every one of them.
 */
function run(first: OutboxMessage, startReal: number, jumps: readonly Jump[], outcome: (n: number) => AttemptOutcome, policy: OutboxPolicy = P): RunResult {
  let row = first;
  let real = startReal;
  let offset = 0;
  let stage = 0;
  let looks = 0;
  const attemptsAt: number[] = [];
  const problems = new Set<string>();
  const tick = (): void => {
    for (const j of jumps) if (j.stage === stage) offset += j.by;
    stage++;
  };
  const done = (end: string): RunResult => ({ row, end, looks, realMs: real - startReal, attemptsAt, problems });
  for (;;) {
    tick();
    looks++;
    assert.ok(looks < 60, `no end is reached: ${JSON.stringify({ row, jumps })}`);
    const now = real + offset;
    const d: SendDecision = decideSend(row, now, policy);
    d.problems.forEach((p) => problems.add(p));
    if (d.action === 'wait') {
      assert.ok(d.untilMs > now);
      if (d.store) row = { ...row, ...d.store };
      real += d.untilMs - now;
    } else if (d.action === 'send') {
      attemptsAt.push(real);
      tick();
      const { reason: _r, problems: found, ...fields } = applyAttempt(row, outcome(attemptsAt.length), real + offset, policy);
      void _r;
      found.forEach((p) => problems.add(p));
      row = { ...row, ...fields };
    } else return done(d.action === 'skip' && d.reason === 'final' ? row.status : d.action);
  }
}

describe('I8: clock jumps', () => {
  const STAGES = 14;
  const fails = (): AttemptOutcome => FAIL;
  const rows: ReadonlyArray<readonly [string, OutboxMessage, number]> = [
    ['new', msg(), T],
    ['due in 5 min', msg({ dueAtMs: T + 5 * MIN }), T],
    ['due in 9 h', msg({ dueAtMs: T + 9 * HOUR }), T],
    ['after attempt 1', failedAt(T + 1000, 1), T + 1000],
    ['after attempt 3', failedAt(T + 5 * MIN, 3), T + 5 * MIN],
    ['after a 429', failedAt(T + 1000, 1, { retryDelayMs: 600_000, nextRetryAtMs: T + 601_000 }), T + 1000],
  ];

  it('without jumps the waits are exactly the delays', () => {
    const r = run(msg(), T, [], fails);
    assert.equal(r.end, 'failed');
    assert.deepEqual(r.attemptsAt.map((t) => t - T), [0, 30_000, 90_000, 210_000, 450_000]);
    assert.equal(r.problems.size, 0);
  });
  it('one jump of +-24 h at every stage: an end is reached, after a step back the message is still sent', () => {
    for (const [name, row, start] of rows) {
      for (let stage = 0; stage < STAGES; stage++) {
        for (const by of [-DAY, DAY, -DAY + 17 * MIN, -2 * HOUR, 2 * HOUR]) {
          const label = `${name}, stage ${stage}, ${by}`;
          const plan = [{ stage, by }];
          const failing = run(row, start, plan, fails);
          assert.ok(['failed', 'expired', 'expire'].includes(failing.end), label);
          assert.ok(failing.looks <= 2 * P.maxAttempts + 3, `${label}: ${failing.looks} looks`);
          assert.ok(failing.attemptsAt.length <= P.maxAttempts, label);
          const sent = run(row, start, plan, () => ({ kind: 'success' }));
          if (by < 0) {
            assert.equal(sent.end, 'sent', label);
            assert.equal(failing.end, 'failed', label); // all attempts were made
            // at most one extra full wait
            const plainMs = run(row, start, [], () => ({ kind: 'success' })).realMs;
            assert.ok(sent.realMs <= 2 * plainMs, `${label}: ${sent.realMs} instead of ${plainMs}`);
          } else assert.ok(['sent', 'expire'].includes(sent.end), label);
        }
      }
    }
  });
  it('two jumps (back and forward again, back twice, forward and back) at every pair of stages', () => {
    for (const [name, row, start] of rows) {
      for (let a = 0; a < STAGES; a++) {
        for (let b = a; b < STAGES; b++) {
          for (const [x, y] of [[-DAY, DAY], [-DAY, -DAY], [DAY, -DAY]] as const) {
            const label = `${name}: ${x} at ${a}, ${y} at ${b}`;
            const r = run(row, start, [{ stage: a, by: x }, { stage: b, by: y }], fails);
            assert.ok(['failed', 'expired', 'expire'].includes(r.end), label);
            assert.ok(r.looks <= 2 * P.maxAttempts + 4, `${label}: ${r.looks} looks`);
            // a clock that went back and was corrected does not lose the message
            if (x < 0) assert.ok(r.attemptsAt.length >= 1, label);
            if (x < 0) assert.equal(run(row, start, [{ stage: a, by: x }, { stage: b, by: y }], () => ({ kind: 'success' })).end, 'sent', label);
          }
        }
      }
    }
  });
  it('the retry-after of a 429 is kept in real time, also over a step back and its correction', () => {
    const limited = (n: number): AttemptOutcome => (n === 1 ? { kind: 'failure', retryable: true, retryAfterMs: 600_000 } : { kind: 'success' });
    // stages: 0 look, 1 result, 2 and later looks
    for (let a = 0; a < 6; a++) {
      for (const plan of [[{ stage: a, by: -DAY }], [{ stage: a, by: -DAY }, { stage: a + 1, by: DAY }], [{ stage: a, by: -DAY }, { stage: a + 2, by: DAY }]]) {
        const r = run(msg(), T, plan, limited);
        assert.equal(r.end, 'sent');
        const [first = 0, second = 0] = r.attemptsAt;
        assert.ok(second - first >= 600_000, `${JSON.stringify(plan)}: ${second - first}`);
        assert.ok(second - first <= 1_200_000, `${JSON.stringify(plan)}: ${second - first}`);
      }
    }
  });
  it('the wait restarts once: the new end is stored, and a look before it does not move it', () => {
    const row = failedAt(T, 3); // 120 s
    const now = T - DAY;
    const first = decideSend(row, now, P);
    assert.deepEqual(first, wait(now + 120_000, true, 'outbox.created_in_future', 'outbox.clock_jumped'));
    const stored = { ...row, nextRetryAtMs: now + 120_000 };
    for (const later of [1, 30_000, 119_999]) {
      assert.deepEqual(decideSend(stored, now + later, P), wait(now + 120_000, false, 'outbox.created_in_future', 'outbox.clock_jumped'));
    }
    // a worker whose clock is a little behind does not restart it again
    assert.deepEqual(decideSend(stored, now - SKEW, P), wait(now + 120_000, false, 'outbox.created_in_future', 'outbox.clock_jumped'));
    assert.deepEqual(decideSend(stored, now - SKEW - 1, P).action === 'wait' && decideSend(stored, now - SKEW - 1, P), wait(now - SKEW - 1 + 120_000, true, 'outbox.created_in_future', 'outbox.clock_jumped'));
    assert.deepEqual(decideSend(stored, now + 120_000, P), { action: 'send', problems: ['outbox.created_in_future', 'outbox.clock_jumped'] });
    // the clock is right again: the original wait counts, and it is stored for the poller
    assert.deepEqual(decideSend(stored, T + 1000, P), wait(T + 120_000, true));
  });
  it('an attempt before the creation: the clock was behind, the wait restarts once', () => {
    const row = failedAt(T - DAY, 3);
    assert.deepEqual(decideSend(row, T + 1000, P), wait(T + 121_000, true, 'outbox.clock_jumped'));
    const stored = { ...row, nextRetryAtMs: T + 121_000 };
    assert.deepEqual(decideSend(stored, T + 60_000, P), wait(T + 121_000, false, 'outbox.clock_jumped'));
    assert.deepEqual(decideSend(stored, T + 121_000, P), { action: 'send', problems: ['outbox.clock_jumped'] });
    // inside the skew, or while the clock is still behind, the attempt counts as it is
    assert.deepEqual(decideSend(failedAt(T - SKEW, 3), T, P), wait(T - SKEW + 120_000, false));
    assert.deepEqual(decideSend(failedAt(T - SKEW - 1, 3), T, P), wait(T + 120_000, true, 'outbox.clock_jumped'));
    assert.deepEqual(decideSend(failedAt(T - SKEW - 1, 3), T - SKEW, P), wait(T - SKEW + 120_000, true, 'outbox.clock_jumped'));
    assert.deepEqual(decideSend(failedAt(T - SKEW - 1, 3), T - SKEW - 1, P), wait(T - SKEW - 1 + 120_000, false, 'outbox.created_in_future'));
  });
  it('the time a restart has cost is not held against the message, but no more than that', () => {
    const due = msg({ dueAtMs: T + 9 * HOUR, nextRetryAtMs: T - 5 * HOUR });
    assert.deepEqual(decideSend(due, T + 19 * HOUR, P), send);
    assert.equal(decideSend(due, T + 19 * HOUR + 1, P).action, 'expire');
    // an end that differs only by the skew is not a restart
    const same = msg({ dueAtMs: T + 9 * HOUR, nextRetryAtMs: T + 9 * HOUR - SKEW });
    assert.equal(decideSend(same, T + 10 * HOUR + 1, P).action, 'expire');
    assert.equal(decideSend({ ...same, nextRetryAtMs: T + 9 * HOUR - SKEW - 1 }, T + 10 * HOUR + 1, P).action, 'send');
  });
  it('inside the skew nothing is restarted or reported', () => {
    assert.deepEqual(decideSend(failedAt(T, 1), T - SKEW, P), wait(T + 30_000, false));
    assert.deepEqual(decideSend(failedAt(T, 1, { createdAtMs: T - SKEW }), T - SKEW - 1, P), wait(T - SKEW - 1 + 30_000, true, 'outbox.clock_jumped'));
  });
});

describe('N1: clocks of the API and the worker differ', () => {
  it('a message created in the future is sent and reported, whatever the difference', () => {
    assert.deepEqual(decideSend(msg({ createdAtMs: T + SKEW }), T, P), send);
    for (const ahead of [SKEW + 1, 10 * MIN, DAY, 400 * DAY]) {
      assert.deepEqual(decideSend(msg({ createdAtMs: T + ahead }), T, P), { action: 'send', problems: ['outbox.created_in_future'] });
      const ok = run(msg({ createdAtMs: T + ahead }), T, [], () => ({ kind: 'success' }));
      assert.equal(ok.end, 'sent');
      // bounded: five attempts with the normal backoff, not a loop until the clocks agree
      const r = run(msg({ createdAtMs: T + ahead }), T, [], () => FAIL);
      assert.deepEqual([r.end, r.attemptsAt.length], ['failed', 5]);
      // when the clocks meet in the middle of the retries one wait is repeated
      assert.ok(r.realMs === 450_000 || (ahead < HOUR && r.realMs <= 2 * 450_000), String(r.realMs));
    }
  });
  it('a delayed step created in the future waits its own delay once, not until the clocks agree', () => {
    const r = run(msg({ createdAtMs: T + DAY, dueAtMs: T + DAY + 5 * MIN }), T, [], () => ({ kind: 'success' }));
    assert.deepEqual([r.end, r.realMs], ['sent', 5 * MIN]);
    assert.ok(r.problems.has('outbox.created_in_future'));
  });
  it('a long retry-after is measured from now, not from the future creation', () => {
    const f = (ms: number) => applyAttempt(msg({ createdAtMs: T + DAY }), { kind: 'failure', retryable: true, retryAfterMs: ms }, T, P).reason;
    assert.equal(f(HOUR), 'retry');
    assert.equal(f(HOUR + 1), 'expired_before_retry');
  });
  it('the numbers that are not in the spec have no default', () => {
    assert.deepEqual(Object.keys(SPEC_OUTBOX_POLICY).sort(), ['baseDelayMs', 'expiryMs', 'maxAttempts']);
  });
});

describe('outbox: bad data never throws and never loses a message', () => {
  it('a policy is checked strictly before use', () => {
    assert.deepEqual(validateOutboxPolicy(P), []);
    assert.deepEqual(validateOutboxPolicy({ ...P, clockSkewMs: 0 }), []);
    assert.deepEqual(validateOutboxPolicy({ maxAttempts: 1, expiryMs: 1, baseDelayMs: 1, clockSkewMs: 1, maxWaitMs: 1 }), []);
    for (const k of ['maxAttempts', 'expiryMs', 'baseDelayMs', 'clockSkewMs', 'maxWaitMs'] as const) {
      for (const v of [...GARBAGE, -1, null]) assert.deepEqual(validateOutboxPolicy({ ...P, [k]: v }), [k], `${k} ${String(v)}`);
      if (k !== 'clockSkewMs') assert.deepEqual(validateOutboxPolicy({ ...P, [k]: 0 }), [k]);
    }
    assert.deepEqual(validateOutboxPolicy({ ...P, maxAttempts: 2.5 }), ['maxAttempts']);
  });
  it('a bad policy falls back to the spec and is reported', () => {
    for (const v of [...GARBAGE, -1, null]) {
      const p: OutboxPolicy = { maxAttempts: bad(v), expiryMs: bad(v), baseDelayMs: bad(v), clockSkewMs: bad(v), maxWaitMs: bad(v) };
      assert.deepEqual(decideSend(msg(), T + HOUR, p), { action: 'send', problems: ['outbox.invalid_policy'] });
      assert.equal(decideSend(msg(), T + HOUR + 1, p).action, 'expire');
      assert.equal(decideSend(failedAt(T, 5), T, p).action, 'fail');
      const r = applyAttempt(msg(), FAIL, T, p);
      assert.deepEqual([r.status, r.retryDelayMs, r.problems], ['pending', 30_000, ['outbox.invalid_policy']]);
    }
    for (const none of [null, undefined]) {
      assert.equal(decideSend(msg(), T, none as unknown as OutboxPolicy).action, 'send');
      assert.equal(applyAttempt(msg(), { kind: 'success' }, T, none as unknown as OutboxPolicy).status, 'sent');
    }
    // without a usable skew every step back counts
    assert.ok(decideSend(msg({ createdAtMs: T + 1 }), T, { ...P, clockSkewMs: Number.NaN }).problems.includes('outbox.created_in_future'));
    const noMaxWait = { ...P, maxWaitMs: Number.NaN };
    assert.equal(run(msg({ dueAtMs: T + 9 * HOUR }), T, [], () => ({ kind: 'success' }), noMaxWait).realMs, HOUR);
  });
  it('a broken clock of the worker touches nothing', () => {
    for (const v of [...GARBAGE, null]) {
      assert.deepEqual(decideSend(msg(), bad(v), P), { action: 'skip', reason: 'invalid_clock', problems: ['outbox.invalid_now'] }, String(v));
    }
  });
  it('an unknown status is skipped and reported, not taken for a final one', () => {
    for (const status of ['sending', '', null, undefined]) {
      const row = msg({ status: status as unknown as 'pending' });
      assert.deepEqual(decideSend(row, T, P), { action: 'skip', reason: 'unknown_status', problems: ['outbox.unknown_status'] });
      const r = applyAttempt(row, { kind: 'success' }, T, P);
      assert.deepEqual([r.status, r.problems], ['sent', ['outbox.unknown_status']]);
    }
  });
  it('every field may be garbage: the message is sent or waits within a bound, and the field is reported', () => {
    const codes = {
      createdAtMs: 'outbox.invalid_created_at', dueAtMs: 'outbox.invalid_due_at', attempts: 'outbox.invalid_attempts',
      nextRetryAtMs: 'outbox.invalid_next_retry', lastAttemptAtMs: 'outbox.invalid_last_attempt', retryDelayMs: 'outbox.invalid_retry_delay',
    } as const;
    for (const base of [failedAt(T, 1), failedAt(T, 1, { dueAtMs: T - MIN })]) {
      for (const [field, code] of Object.entries(codes)) {
        for (const v of GARBAGE) {
          if (v === undefined && (field === 'dueAtMs' || field === 'nextRetryAtMs')) continue; // absent
          if (v === 9e15 && field === 'attempts') continue; // a number of attempts, all used
          const r = run({ ...base, [field]: v }, T + 1000, [], () => ({ kind: 'success' }));
          assert.equal(r.end, 'sent', `${field} ${String(v)}`);
          assert.ok(r.problems.has(code), `${field} ${String(v)}`);
          assert.ok(r.realMs <= 60_000, `${field} ${String(v)}: ${r.realMs}`);
          // and it ends when nothing helps
          assert.equal(run({ ...base, [field]: v }, T + 1000, [], () => FAIL).end, 'failed', `${field} ${String(v)}`);
        }
      }
    }
  });
  it('a negative or fractional counter starts again from 0', () => {
    for (const attempts of [-1, 1.5, 2 ** 60]) {
      assert.deepEqual(decideSend(msg({ attempts }), T, P), { action: 'send', problems: ['outbox.invalid_attempts'] });
      assert.equal(applyAttempt(msg({ attempts }), FAIL, T, P).attempts, 1);
    }
  });
  it('without a creation time the due time or the last attempt gives the age', () => {
    const c = { createdAtMs: Number.NaN };
    assert.equal(decideSend(msg({ ...c, dueAtMs: T }), T + HOUR, P).action, 'send');
    assert.equal(decideSend(msg({ ...c, dueAtMs: T }), T + HOUR + 1, P).action, 'expire');
    assert.deepEqual(decideSend(msg({ ...c, dueAtMs: T + MIN }), T, P), wait(T + MIN, true, 'outbox.invalid_created_at'));
    assert.equal(decideSend(failedAt(T, 1, c), T + HOUR, P).action, 'send');
    assert.equal(decideSend(failedAt(T, 1, c), T + HOUR + 1, P).action, 'expire');
    assert.deepEqual(decideSend(msg(c), T, P), { action: 'send', problems: ['outbox.invalid_created_at'] });
    assert.equal(run(msg(c), T, [], () => FAIL).end, 'failed');
  });
  it('a due time too far away is brought back to the longest wait', () => {
    const far = msg({ dueAtMs: T + 300 * DAY });
    assert.deepEqual(decideSend(far, T, P), wait(T + P.maxWaitMs, true, 'outbox.due_too_far'));
    const r = run(far, T, [], () => ({ kind: 'success' }));
    assert.deepEqual([r.end, r.realMs], ['sent', P.maxWaitMs]);
    assert.deepEqual(decideSend(msg({ dueAtMs: T + P.maxWaitMs }), T, P), wait(T + P.maxWaitMs, true));
  });
  it('a retry delay longer than the expiry or negative is not believed', () => {
    for (const retryDelayMs of [HOUR + 1, 300 * DAY, -1, null]) {
      assert.deepEqual(decideSend(failedAt(T, 2, { retryDelayMs }), T, P), wait(T + 60_000, false, 'outbox.invalid_retry_delay'), String(retryDelayMs));
    }
    assert.deepEqual(decideSend(failedAt(T, 2, { retryDelayMs: HOUR, nextRetryAtMs: T + HOUR }), T, P), wait(T + HOUR, false));
  });
  it('a missing last attempt is restored from the end of the wait; without both one wait starts now', () => {
    const lost = failedAt(T, 2, { lastAttemptAtMs: null });
    assert.deepEqual(decideSend(lost, T + 1000, P), wait(T + 60_000, false, 'outbox.invalid_last_attempt'));
    const both = { ...lost, nextRetryAtMs: null };
    assert.deepEqual(decideSend(both, T + 1000, P), wait(T + 61_000, true, 'outbox.invalid_last_attempt'));
    assert.equal(run(both, T + 1000, [], () => ({ kind: 'success' })).realMs, 60_000);
    // only the delay is missing, or nothing about the wait is known
    assert.deepEqual(decideSend({ ...lost, retryDelayMs: null }, T + 1000, P), wait(T + 60_000, false, 'outbox.invalid_retry_delay', 'outbox.invalid_last_attempt'));
    assert.deepEqual(decideSend({ ...both, retryDelayMs: null }, T + 1000, P), { action: 'send', problems: ['outbox.invalid_retry_delay', 'outbox.invalid_last_attempt'] });
  });
  it('applyAttempt never throws after a send: bad clock, bad outcome, bad row', () => {
    for (const v of [...GARBAGE, null]) {
      const ok = applyAttempt(msg(), { kind: 'success' }, bad(v), P);
      assert.deepEqual([ok.status, ok.lastAttemptAtMs, ok.problems], ['sent', null, ['outbox.invalid_now']]);
      const f = applyAttempt(msg(), FAIL, bad(v), P);
      assert.deepEqual([f.status, f.attempts, f.nextRetryAtMs, f.retryDelayMs, f.problems], ['pending', 1, null, 30_000, ['outbox.invalid_now']]);
      // the wait is not lost: it starts at the first look with a working clock
      const { reason: _r, problems: _p, ...fields } = f;
      void _r;
      void _p;
      assert.equal(run({ ...msg(), ...fields }, T, [], () => ({ kind: 'success' })).realMs, 30_000);
      const all = applyAttempt(msg({ attempts: v === 9e15 ? -1 : bad(v), createdAtMs: bad(v), nextRetryAtMs: bad(v), lastAttemptAtMs: bad(v), retryDelayMs: bad(v), dueAtMs: bad(v) }), FAIL, bad(v), P);
      assert.deepEqual([all.status, all.attempts], ['pending', 1]);
    }
    const outcomes: readonly unknown[] = [null, undefined, {}, { kind: 'x' }, { kind: 'failure' }, { kind: 'failure', retryable: 'no' }, 7];
    for (const o of outcomes) {
      const r = applyAttempt(msg(), o as AttemptOutcome, T, P);
      assert.deepEqual([r.status, r.attempts, r.problems], ['pending', 1, ['outbox.invalid_outcome']], JSON.stringify(o));
      assert.equal(applyAttempt(failedAt(T, 4), o as AttemptOutcome, T, P).status, 'failed');
    }
    const hour: AttemptOutcome = { kind: 'failure', retryable: true, retryAfterMs: HOUR };
    assert.equal(applyAttempt(msg({ createdAtMs: Number.NaN }), hour, T, P).status, 'pending');
    assert.equal(applyAttempt(msg(), hour, Number.NaN, P).status, 'pending');
    assert.equal(applyAttempt(failedAt(T, 1, { createdAtMs: Number.NaN }), FAIL, T + HOUR - 60_000, P).status, 'pending');
    assert.equal(applyAttempt(failedAt(T, 1, { createdAtMs: Number.NaN }), FAIL, T + HOUR - 59_999, P).status, 'expired');
  });
});
