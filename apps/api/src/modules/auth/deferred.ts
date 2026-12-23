// Work of sign-in that runs AFTER the answer was sent (T-434): the write and the mail of verify-email resend and password forgot. Their
// answer is then made of in-memory checks only (the window of the client, the pause of the address), so it takes the same time for an
// address with an account and one without: no lookup, no transaction, no mail before it (Q-73, the timing half of "the same answer").
// Bounded: a few jobs at once (each holds one connection of the pool for a short transaction) and a short queue; a job beyond it is
// dropped and logged by its label, like a mail over its budget. At shutdown the queue is dropped and the running jobs are awaited, before
// the database closes. A failure is logged by its label only: never an address, a code or a link.
import type { BeforeApplicationShutdown } from '@nestjs/common';
import type { Logger } from '../../app/index.ts';

/** Jobs at once and waiting. */
export const DEFERRED_LIMITS = { running: 2, queued: 64 } as const;

export type DeferredLabel = 'resend' | 'forgot';

interface Job {
  readonly label: DeferredLabel;
  readonly run: () => Promise<void>;
}

export class DeferredWork implements BeforeApplicationShutdown {
  readonly #waiting: Job[] = [];
  readonly #running = new Set<Promise<void>>();
  readonly #logger: Logger;
  readonly #limits: { readonly running: number; readonly queued: number };
  #closed = false;

  constructor(logger: Logger, limits: { readonly running: number; readonly queued: number } = DEFERRED_LIMITS) {
    if (!Number.isInteger(limits.running) || limits.running < 1 || !Number.isInteger(limits.queued) || limits.queued < 0) {
      throw new RangeError('deferred work: running a positive integer, queued a whole number');
    }
    this.#logger = logger;
    this.#limits = limits;
  }

  /** Runs the job now or after the ones before it; false when it was dropped (queue full or shutting down). Never throws. */
  defer(label: DeferredLabel, run: () => Promise<void>): boolean {
    if (this.#closed || (this.#running.size >= this.#limits.running && this.#waiting.length >= this.#limits.queued)) {
      this.#logger.warn('auth.deferred_dropped', { job: label });
      return false;
    }
    const job = { label, run };
    if (this.#running.size < this.#limits.running) this.#start(job);
    else this.#waiting.push(job);
    return true;
  }

  /** Resolves when nothing runs and nothing waits (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.#closed = true;
    if (this.#waiting.length > 0) this.#logger.warn('auth.deferred_dropped', { job: 'shutdown', dropped: this.#waiting.length });
    this.#waiting.length = 0;
    await this.idle();
  }

  #start(job: Job): void {
    let started: Promise<void>;
    try {
      started = job.run();
    } catch (error) {
      started = Promise.reject(error instanceof Error ? error : new Error('the job threw'));
    }
    const running: Promise<void> = started
      // The name of the error only: a database error can quote the values of its statement.
      .catch((error: unknown) => this.#logger.warn('auth.deferred_failed', { job: job.label, error: error instanceof Error ? error.name : 'unknown' }))
      .finally(() => {
        this.#running.delete(running);
        const next = this.#closed ? undefined : this.#waiting.shift();
        if (next !== undefined) this.#start(next);
      });
    this.#running.add(running);
  }
}
