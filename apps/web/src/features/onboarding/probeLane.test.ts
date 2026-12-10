import { describe, expect, it } from 'vitest';
import { ApiError, isAbort } from '../../app/public';
import { createProbeLane, wait } from './probeLane';

const busy = (): ApiError => new ApiError({ code: 'rate_limited', status: 429, message: 'busy' });
const live = (): AbortSignal => new AbortController().signal;

describe('the probe lane', () => {
  it('runs one job at a time, in order, also after a failure', async () => {
    const lane = createProbeLane(0, 0);
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const job = (n: number, fail = false) => async (): Promise<number> => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 2));
      running -= 1;
      order.push(n);
      if (fail) throw new Error('boom');
      return n;
    };
    const results = await Promise.allSettled([lane.run(job(1), live()), lane.run(job(2, true), live()), lane.run(job(3), live())]);
    expect(most).toBe(1);
    expect(order).toEqual([1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('retries a 429 at most `retries` times, then gives the 429 up', async () => {
    let n = 0;
    const lane = createProbeLane(1, 2);
    await expect(lane.run(() => { n += 1; return Promise.reject(busy()); }, live())).rejects.toBeInstanceOf(ApiError);
    expect(n).toBe(3);
  });

  it('a 429 then an answer gives the answer', async () => {
    let n = 0;
    const lane = createProbeLane(1, 3);
    await expect(lane.run(() => ((n += 1) === 1 ? Promise.reject(busy()) : Promise.resolve('ok')), live())).resolves.toBe('ok');
    expect(n).toBe(2);
  });

  it('any other failure is not retried', async () => {
    let n = 0;
    const lane = createProbeLane(1, 3);
    await expect(lane.run(() => { n += 1; return Promise.reject(new ApiError({ code: 'internal', status: 500, message: 'x' })); }, live())).rejects.toBeInstanceOf(ApiError);
    expect(n).toBe(1);
  });

  it('an abort during the wait ends at once with an abort, and nothing more is asked', async () => {
    let n = 0;
    const controller = new AbortController();
    const lane = createProbeLane(60_000, 3);
    const run = lane.run(() => { n += 1; return Promise.reject(busy()); }, controller.signal);
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    const error: unknown = await run.catch((e: unknown) => e);
    expect(isAbort(error)).toBe(true);
    expect(n).toBe(1);
  });

  it('wait: an already aborted signal rejects at once; a whole-number count of retries from 0 and a finite wait are required', async () => {
    const c = new AbortController();
    c.abort();
    await expect(wait(10, c.signal)).rejects.toSatisfy(isAbort);
    expect(() => createProbeLane(Number.NaN)).toThrow(RangeError);
    expect(() => createProbeLane(-1)).toThrow(RangeError);
    expect(() => createProbeLane(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => createProbeLane(0, 1.5)).toThrow(RangeError);
    expect(() => createProbeLane(0, -1)).toThrow(RangeError);
  });
});
