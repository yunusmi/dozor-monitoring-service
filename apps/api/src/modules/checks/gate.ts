// Test runs of checks (POST /checks/test) are bounded per process. Since T-202 the probe runs outside the transaction of its request
// (app/probe-steps.ts) under TEST_PROBE_CAPS of probe.ts (the same numbers per caller and process, and one per company): this gate
// bounds only step 1, the work in the transaction before the probe. At most one run per caller and a few per process; a refusal is 429
// rate_limited with Retry-After, never a queue (a queue would hold the connection of the waiting request).
import { ApiError } from '../../app/index.ts';

export interface TestRunLimits {
  /** Test runs of one caller at once in this process. */
  readonly perCaller: number;
  /** Test runs at once in this process. */
  readonly perProcess: number;
}

export const TEST_RUN_LIMITS: TestRunLimits = { perCaller: 1, perProcess: 2 };
/** Seconds a refused caller is told to wait: a run lasts at most TEST_MAX_TIMEOUT_MS (10 s) plus the work around it. */
export const TEST_RUN_RETRY_S = 10;

/** Injection token of the TestRuns of the checks module. */
export const TEST_RUNS = Symbol('dozor.checks.test-runs');

export class TestRuns {
  readonly #limits: TestRunLimits;
  #running = 0;
  /** Caller key to the runs of that caller in flight; a key leaves the map when its last run ends. */
  readonly #byCaller = new Map<string, number>();

  constructor(limits: TestRunLimits = TEST_RUN_LIMITS) {
    this.#limits = limits;
  }

  /** Runs in flight in this process (for tests). */
  get running(): number {
    return this.#running;
  }

  /** Runs `fn` when the caller and the process have a free slot; otherwise refuses at once. */
  async run<T>(caller: string, fn: () => Promise<T>): Promise<T> {
    const mine = this.#byCaller.get(caller) ?? 0;
    if (mine >= this.#limits.perCaller) throw busy('a test of yours is running, try again when it ends');
    if (this.#running >= this.#limits.perProcess) throw busy('too many tests are running, try again later');
    this.#running += 1;
    this.#byCaller.set(caller, mine + 1);
    try {
      return await fn();
    } finally {
      this.#running -= 1;
      const left = (this.#byCaller.get(caller) ?? 1) - 1;
      if (left <= 0) this.#byCaller.delete(caller);
      else this.#byCaller.set(caller, left);
    }
  }
}

function busy(message: string): ApiError {
  return new ApiError('rate_limited', message, { headers: { 'retry-after': String(TEST_RUN_RETRY_S) } });
}
