// Work of sign-in that runs AFTER the answer was sent (T-434): the write and the mail of verify-email resend and password forgot. Their
// answer is then made of in-memory checks only (the window of the client, the pause of the address), so it takes the same time for an
// address with an account and one without: no lookup, no transaction, no mail before it (Q-73, the timing half of "the same answer").
// Bounded: a few jobs at once (each holds one connection of the pool for a short transaction) and a short queue; a job beyond it is
// dropped and logged, grouped per minute like dropped mail.
// Shutdown: `onApplicationShutdown` runs after Nest closed the HTTP server (app.close: before-shutdown hooks, dispose of the server,
// then the shutdown hooks; the database is closed after app.close, bootstrap.ts), so every answer that could still defer work has gone.
// The queue is then drained for at most `drainMs`; what is left is dropped and logged. A failure is logged by its label, the name and
// code of the error: never its message (a database error can quote the values of its statement, an address among them).
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Logger } from '../../app/index.ts';
import { GroupedWarning } from './mail-gate.ts';

/** Jobs at once and waiting, and how long shutdown waits for the queue. */
export const DEFERRED_LIMITS = { running: 2, queued: 64, drainMs: 10_000 } as const;

export type DeferredLabel = 'resend' | 'forgot';

export interface DeferredLimits {
  readonly running: number;
  readonly queued: number;
  readonly drainMs: number;
}

interface Job {
  readonly label: DeferredLabel;
  readonly run: () => Promise<void>;
}

/** An error to log at error level without its message: the label of the job, the name and the code of what failed. */
function failureOf(label: DeferredLabel, error: unknown): Error {
  const failure = new Error(`deferred ${label} failed`);
  failure.name = error instanceof Error ? error.name : 'NonError';
  const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined;
  if (typeof code === 'string' || typeof code === 'number') Reflect.set(failure, 'code', code);
  return failure;
}

export class DeferredWork implements OnApplicationShutdown {
  readonly #waiting: Job[] = [];
  readonly #running = new Set<Promise<void>>();
  readonly #logger: Logger;
  readonly #limits: DeferredLimits;
  readonly #drops: GroupedWarning;
  #accepting = true;

  constructor(logger: Logger, now: () => number, limits: DeferredLimits = DEFERRED_LIMITS) {
    const whole = (value: number, min: number): boolean => Number.isInteger(value) && value >= min;
    if (!whole(limits.running, 1) || !whole(limits.queued, 0) || !whole(limits.drainMs, 0)) {
      throw new RangeError('deferred work: running a positive integer, queued and drainMs whole numbers');
    }
    this.#logger = logger;
    this.#limits = limits;
    this.#drops = new GroupedWarning(logger, 'auth.deferred_dropped', now);
  }

  /** Runs the job now or after the ones before it; false when it was dropped (queue full or shutting down). Never throws. */
  defer(label: DeferredLabel, run: () => Promise<void>): boolean {
    if (!this.#accepting) {
      this.#drops.note(`${label}:shutdown`, { job: label, reason: 'shutdown' });
      return false;
    }
    if (this.#running.size >= this.#limits.running && this.#waiting.length >= this.#limits.queued) {
      this.#drops.note(`${label}:full`, { job: label, reason: 'full' });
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

  /** After the HTTP server closed: no new work; the queue runs for at most `drainMs`, the rest is dropped. */
  async onApplicationShutdown(): Promise<void> {
    this.#accepting = false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), this.#limits.drainMs);
    });
    const outcome = await Promise.race([this.idle().then(() => 'done' as const), deadline]);
    clearTimeout(timer);
    if (outcome === 'late') {
      const left = this.#waiting.length + this.#running.size;
      this.#waiting.length = 0;
      this.#logger.warn('auth.deferred_dropped', { reason: 'shutdown_timeout', dropped: left });
    }
  }

  #start(job: Job): void {
    let started: Promise<void>;
    try {
      started = job.run();
    } catch (error) {
      started = Promise.reject(error instanceof Error ? error : new Error('the job threw'));
    }
    const running: Promise<void> = started
      .catch((error: unknown) => this.#logger.error('auth.deferred_failed', failureOf(job.label, error)))
      .finally(() => {
        this.#running.delete(running);
        const next = this.#waiting.shift();
        if (next !== undefined) this.#start(next);
      });
    this.#running.add(running);
  }
}
