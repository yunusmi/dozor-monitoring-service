// The three steps of a probe outside the transaction of its request (probe-steps.ts), against a fake database that records which
// transactions are open while the probe runs and what was committed when.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, FoundationError } from './errors.ts';
import { type Detached, detached, type Finish, type FirstStep, type ProbeCaps, type ProbeEnd, probeInSteps, ProbeSlots, runDetached, type SettleStep, settleCommitted } from './probe-steps.ts';

const CAPS: ProbeCaps = { name: 'test.probe', perProcess: 2, perCompany: 1, perCaller: 1, timeoutMs: 1_000 };

/** Transactions of the fake: writes become visible only at COMMIT; `open` counts the ones running. */
class FakeDb {
  open = 0;
  readonly log: string[] = [];
  readonly committed: string[] = [];

  async tx<T>(name: string, fn: (write: (row: string) => void) => Promise<T>): Promise<T> {
    this.open += 1;
    this.log.push(`${name}:begin`);
    const pending: string[] = [];
    try {
      const result = await fn((row) => {
        this.log.push(`${name}:write ${row}`);
        pending.push(row);
      });
      this.committed.push(...pending);
      this.log.push(`${name}:commit`);
      return result;
    } catch (error) {
      this.log.push(`${name}:rollback`);
      throw error;
    } finally {
      this.open -= 1;
    }
  }
}

/** Step 3 never gets a real scope here: the fake settles without one. */
const NO_STEP = null as SettleStep | null;

/** The pipeline in small: step 1 a transaction that writes the audit entry and takes the slot, step 3 a second transaction. */
function threeSteps(db: FakeDb, slots: ProbeSlots, probe: Detached, options = { abandonMs: 50 }, abandoned: string[] = []): Promise<unknown> {
  const company = 'org-a';
  const caller = 'user:1';
  return probeInSteps<string, unknown>(
    slots,
    (hold) =>
      db.tx('step1', (write): Promise<FirstStep<string, unknown>> => {
        write('audit');
        write('stamp');
        const lease = hold(probe.caps, company, caller);
        return Promise.resolve({ kind: 'probe', detached: probe, lease, carry: 'carry' });
      }),
    (finish: Finish, _probe, carry) =>
      db.tx('step3', async (write) => {
        expect(carry).toBe('carry');
        const value = await finish(NO_STEP);
        write(`outcome ${String(value)}`);
        return value;
      }),
    {
      run: options,
      abandon: (carry) => {
        abandoned.push(carry);
        return Promise.resolve();
      },
    },
  );
}

function settleNone<P>(probe: (signal: AbortSignal) => Promise<P>, caps: ProbeCaps = CAPS, seen: ProbeEnd<P>[] = []): Detached {
  return detached<P>({
    caps,
    probe,
    settle: {
      kind: 'none',
      run: (end) => {
        seen.push(end);
        return end.kind === 'done' ? end.value : 'timed_out';
      },
    },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('probeInSteps', () => {
  it('commits step 1 (audit, stamp) before the probe; the probe runs with no transaction open; step 3 is a new transaction', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const during: { open: number; committed: string[]; running: number }[] = [];
    const probe = settleNone(() => {
      during.push({ open: db.open, committed: [...db.committed], running: slots.running(CAPS.name) });
      db.log.push('probe');
      return Promise.resolve('verified');
    });
    await expect(threeSteps(db, slots, probe)).resolves.toBe('verified');
    expect(during).toEqual([{ open: 0, committed: ['audit', 'stamp'], running: 1 }]);
    expect(db.log).toEqual(['step1:begin', 'step1:write audit', 'step1:write stamp', 'step1:commit', 'probe', 'step3:begin', 'step3:write outcome verified', 'step3:commit']);
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('a probe that fails: the audit entry of step 1 stays committed, step 3 never runs, the slot is free, step 1 is abandoned', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const probe = settleNone(() => Promise.reject(new Error('boom')));
    const abandoned: string[] = [];
    await expect(threeSteps(db, slots, probe, undefined, abandoned)).rejects.toThrow('boom');
    expect(abandoned).toEqual(['carry']);
    expect(db.committed).toEqual(['audit', 'stamp']);
    expect(db.log.some((line) => line.startsWith('step3'))).toBe(false);
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('step 3 that fails abandons step 1 too; a success and a refused step 1 abandon nothing', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const abandoned: string[] = [];
    const failing = detached({ caps: CAPS, probe: () => Promise.resolve(1), settle: { kind: 'none', run: () => Promise.reject(new Error('settle failed')) } });
    await expect(threeSteps(db, slots, failing, undefined, abandoned)).rejects.toThrow('settle failed');
    expect(abandoned).toEqual(['carry']);
    abandoned.length = 0;
    await expect(threeSteps(db, slots, settleNone(() => Promise.resolve('ok')), undefined, abandoned)).resolves.toBe('ok');
    const busy = slots.acquire(CAPS, 'org-a', 'user:other');
    await expect(threeSteps(db, slots, settleNone(() => Promise.resolve('ok')), undefined, abandoned)).rejects.toBeInstanceOf(ApiError);
    busy.release();
    expect(abandoned).toEqual([]);
  });

  it('a probe that throws before its first await is the same failure', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const probe = settleNone((): Promise<string> => {
      throw new Error('sync');
    });
    await expect(threeSteps(db, slots, probe)).rejects.toThrow('sync');
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('a refused slot rolls step 1 back: no audit entry, no stamp, no probe (429 with Retry-After)', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const busy = slots.acquire(CAPS, 'org-a', 'user:other');
    const calls: string[] = [];
    const probe = settleNone(() => {
      calls.push('probe');
      return Promise.resolve('x');
    });
    const error = await threeSteps(db, slots, probe).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('rate_limited');
    expect((error as ApiError).headers).toEqual({ 'retry-after': '1' });
    expect(db.committed).toEqual([]);
    expect(db.log).toContain('step1:rollback');
    expect(calls).toEqual([]);
    busy.release();
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('a slot taken in step 1 is released when the COMMIT (or anything after the hold) fails', async () => {
    const slots = new ProbeSlots();
    const probe = settleNone(() => Promise.resolve('x'));
    await expect(
      probeInSteps(
        slots,
        (hold) => {
          hold(CAPS, 'org-a', 'user:1');
          return Promise.reject(new Error('commit failed'));
        },
        () => Promise.resolve('never'),
      ),
    ).rejects.toThrow('commit failed');
    expect(slots.running(CAPS.name)).toBe(0);
    // An ordinary answer that took a slot gives it back too.
    await expect(
      probeInSteps<string, string>(
        slots,
        (hold) => {
          hold(CAPS, 'org-a', 'user:1');
          return Promise.resolve({ kind: 'answer', answer: 'plain' });
        },
        () => Promise.resolve('never'),
      ),
    ).resolves.toBe('plain');
    expect(slots.running(CAPS.name)).toBe(0);
    expect(probe.settleIn).toBe('none');
  });

  it('time-out: the probe is aborted and settles as timed_out; its slot is held until it really stops', async () => {
    const db = new FakeDb();
    const slots = new ProbeSlots();
    const seen: ProbeEnd<string>[] = [];
    let stop: () => void = () => undefined;
    let aborted = false;
    const probe = settleNone(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => (aborted = true));
          stop = () => resolve('late');
        }),
      { ...CAPS, timeoutMs: 20 },
      seen,
    );
    await expect(threeSteps(db, slots, probe, { abandonMs: 10_000 })).resolves.toBe('timed_out');
    expect(aborted).toBe(true);
    expect(seen).toEqual([{ kind: 'timed_out' }]);
    expect(slots.running(CAPS.name)).toBe(1);
    stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('a probe that ignores the abort is abandoned after abandonMs: its slot does not stay taken for ever', async () => {
    vi.useFakeTimers();
    const slots = new ProbeSlots();
    const probe = settleNone(() => new Promise<string>(() => undefined), { ...CAPS, timeoutMs: 100 });
    const lease = slots.acquire(probe.caps, 'org-a', 'user:1');
    const finish = runDetached(probe, lease, { abandonMs: 1_000 });
    await vi.advanceTimersByTimeAsync(100);
    await expect((await finish)(null)).resolves.toBe('timed_out');
    expect(slots.running(CAPS.name)).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(slots.running(CAPS.name)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(slots.running(CAPS.name)).toBe(0);
  });

  it('settles in a transaction only with a step, and without one only without', async () => {
    const inTx = detached({ caps: CAPS, probe: () => Promise.resolve(1), settle: { kind: 'transaction', run: (end) => Promise.resolve(end) } });
    const lease = new ProbeSlots().acquire(CAPS, 'o', 'c');
    await expect((await runDetached(inTx, lease))(null)).rejects.toBeInstanceOf(FoundationError);
    const none = settleNone(() => Promise.resolve(1));
    const step = { now: new Date(0) } as unknown as SettleStep;
    await expect((await runDetached(none, new ProbeSlots().acquire(CAPS, 'o', 'c')))(step)).rejects.toBeInstanceOf(FoundationError);
  });
});

describe('ProbeSlots', () => {
  it('per caller, per company, per process; exactly at a cap refuses, one below passes; another company still gets a slot', () => {
    const slots = new ProbeSlots();
    const caps: ProbeCaps = { ...CAPS, perProcess: 3, perCompany: 2, perCaller: 1 };
    const one = slots.acquire(caps, 'org-a', 'user:1');
    expect(() => slots.acquire(caps, 'org-b', 'user:1')).toThrow('of yours');
    const two = slots.acquire(caps, 'org-a', 'user:2');
    // Two callers of org-a hold its cap: a third is refused, org-b is not.
    expect(() => slots.acquire(caps, 'org-a', 'user:3')).toThrow('of the company');
    const three = slots.acquire(caps, 'org-b', 'user:3');
    expect(() => slots.acquire(caps, 'org-c', 'user:4')).toThrow('too many');
    expect(slots.running(caps.name)).toBe(3);
    one.release();
    one.release();
    expect(slots.running(caps.name)).toBe(2);
    slots.acquire(caps, 'org-c', 'user:4').release();
    two.release();
    three.release();
    expect(slots.running(caps.name)).toBe(0);
  });

  it('check refuses exactly when acquire would, and takes nothing', () => {
    const slots = new ProbeSlots();
    slots.check(CAPS, 'org-a', 'user:1');
    slots.check(CAPS, 'org-a', 'user:1');
    expect(slots.running(CAPS.name)).toBe(0);
    const lease = slots.acquire(CAPS, 'org-a', 'user:1');
    expect(() => slots.check(CAPS, 'org-a', 'user:2')).toThrow('of the company');
    expect(() => slots.check(CAPS, 'org-b', 'user:1')).toThrow('of yours');
    slots.check(CAPS, 'org-b', 'user:2');
    expect(() => slots.check({ ...CAPS, perCaller: 0 }, 'org-b', 'user:2')).toThrow(FoundationError);
    lease.release();
    slots.check(CAPS, 'org-a', 'user:2');
  });

  it('kinds are counted apart', () => {
    const slots = new ProbeSlots();
    slots.acquire(CAPS, 'org-a', 'user:1');
    expect(() => slots.acquire({ ...CAPS, name: 'other' }, 'org-a', 'user:1')).not.toThrow();
  });

  it('Retry-After is the time-out of the kind in whole seconds, at least 1', () => {
    const slots = new ProbeSlots();
    slots.acquire({ ...CAPS, timeoutMs: 12_001 }, 'org-a', 'user:1');
    const error = (() => {
      try {
        slots.acquire({ ...CAPS, timeoutMs: 12_001 }, 'org-a', 'user:1');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect((error as ApiError).headers).toEqual({ 'retry-after': '13' });
  });

  it.each([
    ['NaN per process', { perProcess: Number.NaN }],
    ['zero per company', { perCompany: 0 }],
    ['negative per caller', { perCaller: -1 }],
    ['fractional', { perProcess: 1.5 }],
    ['infinite time-out', { timeoutMs: Number.POSITIVE_INFINITY }],
    ['time-out above a minute', { timeoutMs: 60_001 }],
    ['zero time-out', { timeoutMs: 0 }],
    ['empty name', { name: '' }],
  ])('malformed caps fail closed: %s', (_label, change) => {
    const caps = { ...CAPS, ...change };
    expect(() => new ProbeSlots().acquire(caps, 'org-a', 'user:1')).toThrow(FoundationError);
    expect(() => settleNone(() => Promise.resolve(1), caps)).toThrow(FoundationError);
  });

  it('a slot needs a company and a caller', () => {
    expect(() => new ProbeSlots().acquire(CAPS, '', 'user:1')).toThrow(FoundationError);
    expect(() => new ProbeSlots().acquire(CAPS, 'org-a', '')).toThrow(FoundationError);
  });
});

describe('settleCommitted (SettleStep.afterCommit, T-309)', () => {
  it('the callbacks run in order after the COMMIT of the step-3 transaction, not before', async () => {
    const db = new FakeDb();
    const answer = await settleCommitted(
      (commits) =>
        db.tx('step3', (write) => {
          commits.add(() => void db.log.push('first'));
          commits.add(() => void db.log.push('second'));
          write('outcome');
          return Promise.resolve('answer');
        }),
      () => undefined,
    );
    expect(answer).toBe('answer');
    expect(db.log).toEqual(['step3:begin', 'step3:write outcome', 'step3:commit', 'first', 'second']);
  });

  it('a rollback drops every callback and throws on; a callback added after the end is refused', async () => {
    const db = new FakeDb();
    let late: (() => void) | null = null;
    const failed = settleCommitted(
      (commits) =>
        db.tx('step3', () => {
          commits.add(() => void db.log.push('evicted'));
          late = () => commits.add(() => void db.log.push('late'));
          return Promise.reject(new ApiError('conflict', 'changed meanwhile'));
        }),
      () => undefined,
    );
    await expect(failed).rejects.toMatchObject({ code: 'conflict' });
    expect(db.log).toEqual(['step3:begin', 'step3:rollback']);
    expect(late).not.toBeNull();
    expect(() => late?.()).toThrow(FoundationError);
  });

  it('a failing callback goes to onError, the others still run and the answer stays', async () => {
    const errors: unknown[] = [];
    const ran: string[] = [];
    const answer = await settleCommitted(
      (commits) => {
        commits.add(() => {
          throw new Error('cache down');
        });
        commits.add(() => void ran.push('next'));
        return Promise.resolve('answer');
      },
      (error) => errors.push(error),
    );
    expect(answer).toBe('answer');
    expect(ran).toEqual(['next']);
    expect(errors).toEqual([new Error('cache down')]);
  });
});
