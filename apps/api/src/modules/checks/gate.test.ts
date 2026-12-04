// The gate of test runs: one per caller, two per process, refused at once with 429 and Retry-After, slots freed after an error.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { TEST_RUN_LIMITS, TEST_RUN_RETRY_S, TestRuns } from './gate.ts';

/** A run that ends when the test says so. */
function held(): { promise: Promise<string>; end: () => void; fail: () => void } {
  let end = (): void => undefined;
  let fail = (): void => undefined;
  const promise = new Promise<string>((resolve, reject) => {
    end = () => resolve('done');
    fail = () => reject(new Error('boom'));
  });
  return { promise, end, fail };
}

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('test runs gate', () => {
  it('the defaults: one per caller, two per process', () => {
    expect(TEST_RUN_LIMITS).toEqual({ perCaller: 1, perProcess: 2 });
  });

  it('a second run of the same caller is refused at once with rate_limited and Retry-After, never queued', async () => {
    const gate = new TestRuns();
    const first = held();
    const running = gate.run('user:a', () => first.promise);
    let called = false;
    const error = await refusal(
      gate.run('user:a', () => {
        called = true;
        return Promise.resolve('second');
      }),
    );
    expect(called).toBe(false);
    expect(error.code).toBe('rate_limited');
    expect(error.headers).toEqual({ 'retry-after': String(TEST_RUN_RETRY_S) });
    first.end();
    await expect(running).resolves.toBe('done');
    // The slot is free again.
    await expect(gate.run('user:a', () => Promise.resolve('again'))).resolves.toBe('again');
    expect(gate.running).toBe(0);
  });

  it('a third run in the process is refused while two others run; it passes once one ends', async () => {
    const gate = new TestRuns();
    const a = held();
    const b = held();
    const runA = gate.run('user:a', () => a.promise);
    const runB = gate.run('user:b', () => b.promise);
    expect(gate.running).toBe(2);
    expect((await refusal(gate.run('user:c', () => Promise.resolve('c')))).code).toBe('rate_limited');
    a.end();
    await runA;
    await expect(gate.run('user:c', () => Promise.resolve('c'))).resolves.toBe('c');
    b.end();
    await runB;
    expect(gate.running).toBe(0);
  });

  it('a run that fails frees its slots (the caller and the process) and its error goes through', async () => {
    const gate = new TestRuns();
    const a = held();
    const runA = gate.run('user:a', () => a.promise);
    a.fail();
    await expect(runA).rejects.toThrow('boom');
    await expect(gate.run('user:a', () => Promise.resolve('next'))).resolves.toBe('next');
    const thrown = gate.run('user:a', () => Promise.reject(new ApiError('validation_failed', 'bad')));
    await expect(thrown).rejects.toMatchObject({ code: 'validation_failed' });
    expect(gate.running).toBe(0);
  });

  it('limits are parameters', async () => {
    const gate = new TestRuns({ perCaller: 2, perProcess: 3 });
    const runs = [held(), held()];
    const pending = runs.map((r) => gate.run('user:a', () => r.promise));
    expect((await refusal(gate.run('user:a', () => Promise.resolve('x')))).code).toBe('rate_limited');
    for (const r of runs) r.end();
    await Promise.all(pending);
  });
});
