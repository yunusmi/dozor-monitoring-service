// A pool of isolated check threads (node:worker_threads). One run at a time per thread, so a run that crashes, hangs or eats its
// memory takes down only its own thread:
//  - a throw nobody catches, process.exit or an abort of the thread's code ends that thread ('error'/'exit'), never the process;
//  - a run over its time limit is ended with terminate(), which interrupts even a loop that never yields;
//  - the V8 heap of a thread is bounded by resourceLimits: a run beyond it ends the thread with ERR_WORKER_OUT_OF_MEMORY.
// A thread that crashed, was killed or answered with a failure is never used again; a healthy one serves up to `maxRunsPerThread`
// runs (then it is replaced, so nothing of earlier runs stays in its heap for long) and is ended after `idleMs` without work.
// A thread gets an empty environment (no variable of the worker process) and its stdout/stderr are discarded (a library must not
// write into the worker's log). The time limit of a run starts when the thread is ready, so loading the checkers is not counted.
import { type ResourceLimits, Worker } from 'node:worker_threads';
import { isThreadMessage, type RunMessage, type ThreadMessage } from './protocol.ts';

export interface ThreadPoolOptions {
  /** The thread's entry: src/runner/child.ts or its bundle. */
  readonly entry: URL | string;
  /** Node options of the thread; default: those of the process (the bundle needs none, dev inherits its TypeScript loader). */
  readonly execArgv?: readonly string[];
  /** Threads at most; more runs wait for a free one. */
  readonly size: number;
  readonly resourceLimits: ResourceLimits;
  readonly maxRunsPerThread?: number;
  readonly idleMs?: number;
  /** A thread that is not ready in this time is ended (its run is a crash). */
  readonly startTimeoutMs?: number;
}

export type CrashReason = 'memory' | 'error' | 'exit' | 'start';

export type PoolOutcome =
  | { readonly kind: 'done'; readonly value: unknown }
  /** The handler threw. The thread is retired. */
  | { readonly kind: 'failed' }
  | { readonly kind: 'crashed'; readonly reason: CrashReason }
  /** Over its time limit: the thread was terminated. */
  | { readonly kind: 'killed' };

export class PoolClosedError extends Error {
  override readonly name = 'PoolClosedError';
  constructor() {
    super('the check thread pool is closed');
  }
}

type ThreadEvent = { readonly type: 'message'; readonly message: ThreadMessage } | { readonly type: 'death'; readonly reason: CrashReason };

class Thread {
  readonly worker: Worker;
  readonly ready: Promise<boolean>;
  runs = 0;
  dead = false;
  idleTimer: NodeJS.Timeout | null = null;
  listener: ((event: ThreadEvent) => void) | null = null;
  #markReady: (ready: boolean) => void = () => undefined;
  #crash: CrashReason | null = null;

  constructor(options: ThreadPoolOptions, onExit: (thread: Thread) => void) {
    this.worker = new Worker(options.entry, {
      ...(options.execArgv === undefined ? {} : { execArgv: [...options.execArgv] }),
      resourceLimits: options.resourceLimits,
      env: {},
      stdout: true,
      stderr: true,
    });
    this.worker.stdout.resume();
    this.worker.stderr.resume();
    let isReady = false;
    this.ready = new Promise<boolean>((resolve) => {
      this.#markReady = (value) => {
        isReady = isReady || value;
        resolve(value);
      };
    });
    const startTimer = setTimeout(() => {
      if (isReady) return;
      this.#crash = 'start';
      void this.worker.terminate();
    }, options.startTimeoutMs ?? 15_000);
    startTimer.unref();
    this.worker.on('message', (message: unknown) => {
      if (!isThreadMessage(message)) return;
      if (message.type === 'ready') {
        clearTimeout(startTimer);
        this.#markReady(true);
      } else this.listener?.({ type: 'message', message });
    });
    this.worker.on('error', (error: Error) => {
      this.#crash ??= Reflect.get(error, 'code') === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory' : 'error';
    });
    this.worker.on('messageerror', () => {
      this.#crash ??= 'error';
      void this.worker.terminate();
    });
    this.worker.on('exit', () => {
      clearTimeout(startTimer);
      this.dead = true;
      const reason = this.#crash ?? 'exit';
      this.#markReady(false);
      this.listener?.({ type: 'death', reason });
      onExit(this);
    });
  }

  get crashReason(): CrashReason {
    return this.#crash ?? 'exit';
  }

  terminate(): void {
    if (this.dead) return;
    this.dead = true;
    // terminate() resolves with the exit code; an error here means the thread is gone already
    this.worker.terminate().catch(() => undefined);
  }
}

interface Waiter {
  readonly resolve: (thread: Thread) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

export class ThreadPool {
  readonly #o: ThreadPoolOptions;
  readonly #threads = new Set<Thread>();
  readonly #idle: Thread[] = [];
  readonly #waiters: Waiter[] = [];
  #ids = 0;
  #closed = false;

  constructor(options: ThreadPoolOptions) {
    if (!Number.isInteger(options.size) || options.size < 1) throw new RangeError('size must be a positive integer');
    this.#o = options;
  }

  /** Live threads (busy and idle). */
  get threads(): number {
    return this.#threads.size;
  }

  /**
   * Runs `task` in a thread of its own for at most `limitMs` after the thread is ready. Throws the signal's reason when it aborts
   * (the thread is ended) and PoolClosedError after close; every other end of the run is an outcome.
   */
  async run(task: unknown, limitMs: number, signal: AbortSignal): Promise<PoolOutcome> {
    if (this.#closed) throw new PoolClosedError();
    signal.throwIfAborted();
    const thread = await this.#acquire(signal);
    const ready = await raceAbort(thread.ready, signal).catch((error: unknown) => {
      this.#retire(thread);
      throw error;
    });
    if (!ready) {
      this.#retire(thread);
      if (this.#closed) throw new PoolClosedError();
      return { kind: 'crashed', reason: thread.crashReason };
    }
    return new Promise<PoolOutcome>((resolve, reject) => {
      const id = ++this.#ids;
      let settled = false;
      const finish = (outcome: PoolOutcome | { readonly error: unknown }, reuse: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        thread.listener = null;
        if (reuse) this.#release(thread);
        else this.#retire(thread);
        if ('error' in outcome) reject(outcome.error instanceof Error ? outcome.error : new Error('the run could not start'));
        else if (this.#closed && outcome.kind !== 'done') reject(new PoolClosedError());
        else resolve(outcome);
      };
      const timer = setTimeout(() => finish({ kind: 'killed' }, false), limitMs);
      const onAbort = (): void => finish({ error: abortReason(signal) }, false);
      signal.addEventListener('abort', onAbort, { once: true });
      thread.listener = (event) => {
        if (event.type === 'death') finish({ kind: 'crashed', reason: event.reason }, false);
        else if (event.message.type === 'result' && event.message.id === id) {
          thread.runs += 1;
          finish({ kind: 'done', value: event.message.value }, thread.runs < (this.#o.maxRunsPerThread ?? 200));
        } else if (event.message.type === 'failed' && event.message.id === id) finish({ kind: 'failed' }, false);
      };
      thread.worker.ref();
      try {
        thread.worker.postMessage({ type: 'run', id, task } satisfies RunMessage);
      } catch (error) {
        // not cloneable: a fault of the caller, the thread itself is fine
        finish({ error }, true);
      }
    });
  }

  /** Ends every thread; runs in progress and waiting runs reject with PoolClosedError. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new PoolClosedError());
    }
    const threads = [...this.#threads];
    this.#idle.length = 0;
    await Promise.all(threads.map((thread) => thread.worker.terminate().catch(() => undefined)));
    this.#threads.clear();
  }

  #spawn(): Thread {
    const thread = new Thread(this.#o, (gone) => this.#forget(gone));
    this.#threads.add(thread);
    return thread;
  }

  async #acquire(signal: AbortSignal): Promise<Thread> {
    for (;;) {
      const idle = this.#idle.pop();
      if (idle === undefined) break;
      if (idle.idleTimer !== null) clearTimeout(idle.idleTimer);
      idle.idleTimer = null;
      if (!idle.dead) return idle;
    }
    if (this.#threads.size < this.#o.size) return this.#spawn();
    return new Promise<Thread>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(abortReason(signal));
      };
      const waiter: Waiter = { resolve, reject, signal, onAbort };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  /** A healthy thread after a run: to the next waiter, or idle until `idleMs`. */
  #release(thread: Thread): void {
    if (this.#closed || thread.dead) {
      this.#retire(thread);
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(thread);
      return;
    }
    thread.worker.unref();
    thread.idleTimer = setTimeout(() => {
      const index = this.#idle.indexOf(thread);
      if (index >= 0) this.#idle.splice(index, 1);
      this.#retire(thread);
    }, this.#o.idleMs ?? 30_000);
    thread.idleTimer.unref();
    this.#idle.push(thread);
  }

  /** Ends a thread that must not run again; its place goes to the next waiter. */
  #retire(thread: Thread): void {
    thread.terminate();
    this.#forget(thread);
  }

  #forget(thread: Thread): void {
    if (thread.idleTimer !== null) clearTimeout(thread.idleTimer);
    thread.idleTimer = null;
    const index = this.#idle.indexOf(thread);
    if (index >= 0) this.#idle.splice(index, 1);
    if (!this.#threads.delete(thread)) return;
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter === undefined) return;
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(this.#spawn());
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error('the run was aborted'));
      },
    );
  });
}

/** The reason of an abort as an Error (AbortSignal.reason may be anything). */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('the run was aborted');
}
