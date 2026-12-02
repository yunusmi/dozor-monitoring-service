// Delays between attempts to connect: exponential with jitter, reset only after a connection stayed up for a stable period.
// A server that accepts and drops at once therefore never sees a storm of agents reconnecting in step.

export interface BackoffPolicy {
  readonly baseMs: number;
  readonly maxMs: number;
  /** A connection that lived at least this long counts as stable: the next failure starts from baseMs again. */
  readonly stableMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = Object.freeze({ baseMs: 1000, maxMs: 60_000, stableMs: 60_000 });

export class Backoff {
  private attempt = 0;
  constructor(
    private readonly policy: BackoffPolicy,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * The delay before the next attempt. "Equal jitter": half of the exponential step is fixed, the other half random, so the
   * delay grows and never falls to zero.
   */
  next(): number {
    const ceiling = Math.min(this.policy.maxMs, this.policy.baseMs * 2 ** Math.min(this.attempt, 30));
    this.attempt += 1;
    const half = ceiling / 2;
    return Math.round(half + this.random() * half);
  }

  /** A connection that was open for `upMs` ended. Only a stable one resets the steps. */
  connectionEnded(upMs: number): void {
    if (upMs >= this.policy.stableMs) this.attempt = 0;
  }

  /** The server refused the token: wait the longest step from now on, there is no point in hurrying. */
  refused(): void {
    this.attempt = Math.max(this.attempt, 30);
  }

  get attempts(): number {
    return this.attempt;
  }
}
