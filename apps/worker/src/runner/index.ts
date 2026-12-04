// Where the process gets its check runner. Until T-171 delivers the isolated runner there is none: a worker started with
// WORKER_LOCATIONS refuses to start (startWorker), a scheduler-only worker runs. T-171 replaces the body of `checkRunner`.
import type { CheckRunner } from './runner.ts';

export { type CheckRunner, inProcessRunner, type RunResult } from './runner.ts';

export function checkRunner(): CheckRunner | null {
  return null;
}
