import { AbortedError } from '../../app/api/errors';
import { isApiError } from '../../app/public';

/**
 * The API runs ONE test of a check at a time per caller and per company (apps/api checks gate.ts TEST_RUN_LIMITS, probe.ts
 * TEST_PROBE_CAPS) and refuses another with 429 `rate_limited` and Retry-After 10 s. So the wizard sends its probes one after another
 * through one lane, and a 429 that still comes (another tab, a colleague of the same company; the API client has already retried once
 * after Retry-After) is waited out and retried a bounded number of times.
 *
 * ASSUMED: the wait is the server's TEST_RUN_RETRY_S (10 s). The client does not expose the Retry-After of a refused answer.
 */
export const RATE_LIMIT_WAIT_MS = 10_000;
/** Retries of one probe after a 429, beyond the one of the API client. */
export const RATE_LIMIT_RETRIES = 3;

export const isRateLimited = (error: unknown): boolean => isApiError(error) && error.status === 429;

/** Resolves after `ms`; rejects with an abort as soon as `signal` aborts (leaving the step stops the wait at once). */
export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ProbeLane {
  /** Runs `job` after every job queued before it has ended, retrying it after a 429 (at most `retries` times, `waitMs` apart). */
  run<T>(job: () => Promise<T>, signal: AbortSignal): Promise<T>;
}

export function createProbeLane(waitMs: number = RATE_LIMIT_WAIT_MS, retries: number = RATE_LIMIT_RETRIES): ProbeLane {
  if (!(waitMs >= 0) || !Number.isFinite(waitMs)) throw new RangeError('waitMs must be a finite number from 0');
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError('retries must be a whole number from 0');
  let tail: Promise<unknown> = Promise.resolve();
  const attempt = async <T>(job: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    for (let n = 0; ; n += 1) {
      if (signal.aborted) throw new AbortedError();
      try {
        return await job();
      } catch (e) {
        if (!isRateLimited(e) || n >= retries) throw e;
      }
      await wait(waitMs, signal);
    }
  };
  return {
    run(job, signal) {
      const mine = tail.then(() => attempt(job, signal));
      // the next job waits for this one to END, whatever the outcome
      tail = mine.catch(() => undefined);
      return mine;
    },
  };
}
