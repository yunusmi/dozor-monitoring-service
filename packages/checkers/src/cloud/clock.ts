import { performance } from 'node:perf_hooks';

export interface Clock {
  // wall clock, epoch milliseconds: certificate dates only
  readonly epochMs: () => number;
  // monotonic milliseconds: every duration
  readonly monotonicMs: () => number;
  // calls `fn` once after `ms`; the result cancels it
  readonly startTimer: (ms: number, fn: () => void) => () => void;
}

export const systemClock: Clock = {
  epochMs: () => Date.now(),
  monotonicMs: () => performance.now(),
  startTimer: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

export class AbortedError extends Error {
  override readonly name = 'AbortedError';
  constructor() {
    super('aborted');
  }
}

// Waits for `work` unless the signal fires first. `onLate` releases what arrives afterwards (a socket, for example);
// a late rejection has no reader any more and is dropped on purpose.
export function raceSignal<T>(work: Promise<T>, signal: AbortSignal, onLate: (value: T) => void = () => undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    const abort = (): void => {
      aborted = true;
      reject(new AbortedError());
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (aborted) onLate(value);
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        if (!aborted) reject(error instanceof Error ? error : new Error('rejected without an error'));
      },
    );
  });
}

// the bound of timeout_ms in the contract
export const MAX_TIMEOUT_MS = 600_000;

export const isTimeout = (ms: unknown): ms is number =>
  typeof ms === 'number' && Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMEOUT_MS;

// One deadline for a whole check, plus the caller's cancellation. Whichever happens first decides.
export class Deadline {
  readonly #clock: Clock;
  readonly #startedAt: number;
  readonly #timeoutMs: number;
  readonly #controller = new AbortController();
  readonly #external: AbortSignal | undefined;
  readonly #stopTimer: () => void;
  readonly #onCancel = (): void => this.#stop('cancelled');
  #state: 'running' | 'timeout' | 'cancelled' = 'running';

  constructor(clock: Clock, timeoutMs: number, external: AbortSignal | undefined) {
    if (!isTimeout(timeoutMs)) throw new RangeError('invalid timeout');
    this.#clock = clock;
    this.#timeoutMs = timeoutMs;
    this.#startedAt = clock.monotonicMs();
    this.#external = external;
    this.#stopTimer = clock.startTimer(timeoutMs, () => this.#stop('timeout'));
    if (external?.aborted === true) this.#stop('cancelled');
    else external?.addEventListener('abort', this.#onCancel, { once: true });
  }

  #stop(state: 'timeout' | 'cancelled'): void {
    if (this.#state !== 'running') return;
    this.#state = state;
    this.#controller.abort();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get elapsedMs(): number {
    return this.#clock.monotonicMs() - this.#startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.#timeoutMs - this.elapsedMs);
  }

  // A busy event loop delays the timer, so the clock is asked too: an answer at the timeout or later is a timeout.
  get state(): 'running' | 'timeout' | 'cancelled' {
    if (this.#state === 'running' && this.elapsedMs >= this.#timeoutMs) this.#stop('timeout');
    return this.#state;
  }

  // Call before reading a result that has already arrived.
  assertRunning(): void {
    if (this.state !== 'running') throw new AbortedError();
  }

  dispose(): void {
    this.#stopTimer();
    this.#external?.removeEventListener('abort', this.#onCancel);
  }
}
