// Exponential backoff with full jitter, pure: the random source comes in as an argument.

export interface BackoffOptions {
  /** Upper bound of the first delay. */
  readonly initialMs: number;
  /** No delay is longer than this. */
  readonly maxMs: number;
  /** Growth of the upper bound per attempt. */
  readonly factor: number;
}

export const RECONNECT_BACKOFF: BackoffOptions = { initialMs: 250, maxMs: 30_000, factor: 2 };
export const RETRY_BACKOFF: BackoffOptions = { initialMs: 1_000, maxMs: 30_000, factor: 2 };

/** The upper bound of the delay before `attempt` (1-based): initial * factor^(attempt-1), capped. */
export function backoffCeiling(attempt: number, options: BackoffOptions): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be a positive integer');
  if (!(options.initialMs >= 0 && options.maxMs >= options.initialMs && options.factor >= 1))
    throw new RangeError('invalid backoff options');
  // factor^(attempt-1) overflows to Infinity for large attempts; min() keeps the cap.
  return Math.min(options.maxMs, options.initialMs * options.factor ** (attempt - 1));
}

/**
 * Full jitter: uniform in [ceiling/2, ceiling]. Half of the bound is kept so a reconnect storm never retries at once and a delay is never
 * zero; `random` returns a number in [0, 1).
 */
export function backoffDelay(attempt: number, options: BackoffOptions, random: () => number = Math.random): number {
  const ceiling = backoffCeiling(attempt, options);
  const r = random();
  const unit = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
  return Math.round(ceiling / 2 + (ceiling / 2) * unit);
}
