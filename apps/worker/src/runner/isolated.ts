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

/** Time a thread gets beyond the check's timeout before it is ended. */
export const KILL_GRACE_MS = 2_000;
const MAX_STATES = 10_000;
const MAX_STATE_BYTES = 64 * 1024;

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
  /** Closed together with the runner (the loader's database). */
  readonly onClose?: () => Promise<void>;
}

export class IsolatedRunner implements CheckRunner {
  readonly #o: IsolatedRunnerOptions;
  readonly #now: () => number;
  /**
   * What the last run of a check, environment and location left (redis, rabbitmq, k8s, node). PER PROCESS: with several workers of a
   * location the next run may land on another worker and start without it (RabbitMQ no_consumers timers restart, the Redis hit rate of
   * between_runs has no baseline); lost on restart too. See README.md; a shared store is a follow-up task.
   */
  readonly #states = new Map<string, unknown>();

  constructor(options: IsolatedRunnerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  async run(job: RunJob, signal: AbortSignal): Promise<RunResult> {
    const prepared = await this.#o.loader.prepare(job, signal);
    if (prepared.kind === 'result') return prepared.result;
    const key = `${job.orgId}/${job.checkId}/${job.envId}/${job.location}`;
    const task: CheckTask = {
      ...prepared.task,
      // the job's limit is what the consumer waits for; a timeout changed since the publish never makes the run longer
      timeoutMs: Math.min(prepared.task.timeoutMs, job.timeoutMs),
      previous: this.#states.get(key) ?? null,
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
        this.#keepState(key, answer.data.state, fields);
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

  #keepState(key: string, state: unknown, fields: { readonly checkId: string; readonly kind: string }): void {
    // null: nothing new, the state there is stays
    if (state === null || state === undefined) return;
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(state), 'utf8');
    } catch {
      size = Number.POSITIVE_INFINITY;
    }
    this.#states.delete(key);
    if (size > MAX_STATE_BYTES) {
      // the next run starts without a baseline (redis hit rate, rabbitmq timers, k8s restarts, node CPU)
      this.#o.logger.warn('runner.state_dropped', { checkId: fields.checkId, kind: fields.kind });
      return;
    }
    this.#states.set(key, state);
    // the oldest entry goes first (a Map keeps the order of insertion)
    if (this.#states.size > MAX_STATES) {
      const oldest = this.#states.keys().next();
      if (oldest.done !== true) this.#states.delete(oldest.value);
    }
  }
}
