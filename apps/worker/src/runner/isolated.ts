// The isolated check runner: reads the check in the scope of its company, then runs it in a thread of the pool (src/runner/pool.ts)
// under a heap limit and a hard time limit. What the isolation catches is a result, not a retry:
//   the thread crashed           -> no_data check_crashed      (a target that crashes the checker would crash every retry too)
//   it ran out of its heap       -> no_data check_memory_limit
//   it ran past timeout + grace  -> no_data check_stuck        (the checkers stop at the timeout themselves; past it is our fault)
// Such results never alert (no_data) and are visible with their code. A throw (the consumer retries the job) is left for what can
// pass: the database could not be read, the run was aborted (shutdown, the job's time is over), the pool is closed.
import { z } from 'zod';
import type { RunJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import type { CheckLoader } from '../checks/load.ts';
import { runnerResult } from '../checks/result.ts';
import { CLOUD_NETWORK, type NetworkProfile } from '../checks/rules.ts';
import type { CheckTask } from '../checks/task.ts';
import type { ThreadPool } from './pool.ts';
import type { CheckRunner, RunResult } from './runner.ts';
import { type CheckerStateStore, memoryStateStore } from './state-store.ts';

/** Time a thread gets beyond the check's timeout before it is ended. */
export const KILL_GRACE_MS = 2_000;

// The answer of a thread is checked like any input: the thread has handled what a monitored server sent.
const ThreadAnswer = z.object({
  result: z.object({
    outcome: z.enum(['ok', 'fail', 'no_data']),
    latencyMs: z.number().nullable(),
    status: z.number().nullable(),
    error: z.string().nullable(),
    payload: z.record(z.string(), z.unknown()).nullable(),
  }),
  state: z.unknown(),
});

export interface IsolatedRunnerOptions {
  readonly loader: Pick<CheckLoader, 'prepare'>;
  readonly pool: Pick<ThreadPool, 'run' | 'close'>;
  readonly logger: Logger;
  readonly network?: NetworkProfile;
  readonly now?: () => number;
  /**
   * What the last run of a check, environment and location left for the next one (redis, rabbitmq, k8s, node). checkRunner() passes
   * the store shared through Redis (state-store.ts), so the next run finds it on any worker of the location; default: this process only.
   */
  readonly states?: CheckerStateStore;
  /** Closed together with the runner (the loader's database, the Redis client of the states). */
  readonly onClose?: () => Promise<void>;
}

export class IsolatedRunner implements CheckRunner {
  readonly #o: IsolatedRunnerOptions;
  readonly #now: () => number;
  readonly #states: CheckerStateStore;

  constructor(options: IsolatedRunnerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#states = options.states ?? memoryStateStore({ logger: options.logger, now: this.#now });
  }

  async run(job: RunJob, signal: AbortSignal): Promise<RunResult> {
    const prepared = await this.#o.loader.prepare(job, signal);
    if (prepared.kind === 'result') return prepared.result;
    // the job carries the key of the state: company, check, environment, location (never throws; null when there is none)
    const previous = await this.#states.get(job, prepared.task.kind);
    const task: CheckTask = {
      ...prepared.task,
      // the job's limit is what the consumer waits for; a timeout changed since the publish never makes the run longer
      timeoutMs: Math.min(prepared.task.timeoutMs, job.timeoutMs),
      previous,
      // set again by the thread when it starts the run (child.ts): the wait for a thread does not age the state
      nowMs: this.#now(),
      network: this.#o.network ?? CLOUD_NETWORK,
    };
    const outcome = await this.#o.pool.run(task, task.timeoutMs + KILL_GRACE_MS, signal);
    const fields = { checkId: job.checkId, kind: task.kind, location: job.location };
    switch (outcome.kind) {
      case 'done': {
        const answer = ThreadAnswer.safeParse(outcome.value);
        if (!answer.success) {
          this.#o.logger.warn('runner.answer_invalid', fields);
          return runnerResult(task.kind, 'internal_error', { reason: 'answer' });
        }
        // ordered by the slot of the job: a slow run of an older slot never replaces the state of a newer one
        await this.#states.put(job, { kind: task.kind, slotAt: job.slotAt, state: answer.data.state });
        // the checker threw inside the thread (executeTask turned it into a result): a fault of ours, to be seen in the log
        if (answer.data.result.payload?.['code'] === 'internal_error') this.#o.logger.warn('runner.internal_error', { checkId: job.checkId, kind: task.kind });
        return answer.data.result as RunResult;
      }
      case 'failed':
        this.#o.logger.warn('runner.check_failed', fields);
        return runnerResult(task.kind, 'internal_error');
      case 'killed':
        this.#o.logger.warn('runner.check_killed', { ...fields, limitMs: task.timeoutMs + KILL_GRACE_MS });
        return runnerResult(task.kind, 'check_stuck', { limit_ms: task.timeoutMs + KILL_GRACE_MS });
      case 'crashed':
        this.#o.logger.warn('runner.check_crashed', { ...fields, reason: outcome.reason });
        return outcome.reason === 'memory'
          ? runnerResult(task.kind, 'check_memory_limit')
          : runnerResult(task.kind, 'check_crashed', { reason: outcome.reason });
    }
  }

  async close(): Promise<void> {
    await this.#o.pool.close();
    await this.#o.onClose?.();
  }
}
