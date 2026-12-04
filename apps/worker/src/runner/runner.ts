// The seam of the check runner. The worker foundation owns delivery, claims and the result write; the runner (src/runner/isolated.ts)
// reads the check in the scope of its company and runs it in an isolated thread with a heap limit and a hard time limit.
//
// Contract:
//  - `run` resolves with the outcome of the check. A failing service is a result (`outcome: 'fail'` with its error text), not a throw.
//    So is a run the isolation had to stop (crash, memory limit, past its time): `no_data` with the runner's code, never an alert.
//  - `run` throws only when the run itself could not happen (database unreadable, pool closed, aborted): the consumer releases the
//    claim and retries the job with backoff, then dead-letters it.
//  - `signal` aborts on shutdown or when the job's time is over; the runner stops and throws.
//  - error texts must not carry secrets or personal data (they are stored and shown); the writer bounds their length.
import type { NewResult } from '@dozor/database/models/ops';
import type { RunJob } from '../jobs/job.ts';

export interface RunResult {
  readonly outcome: NewResult['outcome'];
  readonly latencyMs: number | null;
  readonly status: number | null;
  readonly error: string | null;
  readonly payload: NewResult['payload'];
}

export interface CheckRunner {
  run(job: RunJob, signal: AbortSignal): Promise<RunResult>;
  /** Ends the runner's threads and connections (after the consumer has stopped). */
  close?(): Promise<void>;
}

/** A runner made of a function, in this process: for tests of the consumer. */
export function inProcessRunner(run: (job: RunJob, signal: AbortSignal) => Promise<RunResult>): CheckRunner {
  return { run };
}
