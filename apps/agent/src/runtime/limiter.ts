// How many runs may be at work together: a budget of memory and a number of runs. Each run reserves what the checker of its
// kind may hold at most (RUN_MEMORY); runs wait in their order, so a heavy run is not overtaken for ever by light ones.
import { getHeapStatistics } from 'node:v8';
import type { CheckKind } from './kinds.ts';

const MiB = 1024 * 1024;

/**
 * Memory one run of a kind may hold at its worst, with room for the objects made of what was read. Derived from the bounds of
 * the checkers: Kafka reads at most 32 MiB of answers and 2,000,000 elements per run (RUN_LIMITS of kafka/wire.ts, N2 of
 * T-073), Kubernetes 48 MiB per run (MAX_RUN_BYTES), node-exporter 8 MiB of body, HTTP 10 MiB of body on the wire and 10 MiB
 * decoded (the body limits of this agent), RabbitMQ 2 MiB of queue list; the rest only reads a few kilobytes.
 */
export const RUN_MEMORY: Readonly<Record<CheckKind, number>> = Object.freeze({
  kafka: 160 * MiB,
  k8s: 144 * MiB,
  node: 32 * MiB,
  http: 48 * MiB,
  rabbitmq: 16 * MiB,
  postgres: 4 * MiB,
  redis: 4 * MiB,
  ssl: 2 * MiB,
  dns: 1 * MiB,
  tcp: 1 * MiB,
});

/** Never more runs at once than this, whatever the memory allows (sockets and the event loop are finite too). */
export const MAX_PARALLEL_RUNS = 64;

/** Half of the heap the process may grow to; an explicit setting wins. */
export function memoryBudget(settingMb: number | null): number {
  if (settingMb !== null) return settingMb * MiB;
  return Math.floor(getHeapStatistics().heap_size_limit / 2);
}

export class LimiterAborted extends Error {
  constructor() {
    super('aborted while waiting');
    this.name = 'LimiterAborted';
  }
}

interface Waiter {
  readonly weight: number;
  readonly grant: () => void;
}

export class MemoryLimiter {
  private used = 0;
  private runs = 0;
  private readonly queue: Waiter[] = [];

  constructor(
    readonly budget: number,
    readonly maxRuns: number = MAX_PARALLEL_RUNS,
  ) {
    if (!(budget > 0) || !(maxRuns >= 1)) throw new RangeError('limiter bounds');
  }

  /** Waits for room; the returned function gives it back (once). A run heavier than the whole budget runs alone. */
  acquire(weight: number, signal?: AbortSignal): Promise<() => void> {
    const need = Math.min(Math.max(weight, 1), this.budget);
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new LimiterAborted());
        return;
      }
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new LimiterAborted());
        // a waiter at the head may have held up the others
        this.drain();
      };
      const waiter: Waiter = {
        weight: need,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          this.used += need;
          this.runs += 1;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.used -= need;
            this.runs -= 1;
            this.drain();
          });
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
      this.drain();
    });
  }

  private drain(): void {
    for (;;) {
      const head = this.queue[0];
      if (head === undefined || this.runs >= this.maxRuns || this.used + head.weight > this.budget) return;
      this.queue.shift();
      head.grant();
    }
  }

  get inUse(): number {
    return this.used;
  }

  get running(): number {
    return this.runs;
  }

  get waiting(): number {
    return this.queue.length;
  }
}
