// Rate limit of the API (BUSINESS_LOGIC 12): a fixed window per key, in the memory of this process. Two keys per request: the address
// before anything is read, then the caller (user, token, agent) after authentication. The table is bounded: when it is full the expired
// windows are dropped, and if none is expired a new key is refused rather than letting memory grow (fail closed).
// Values are parameters (no product decision yet); behind a proxy the address is the proxy's unless Express trusts it (deployment).
import { ApiError } from './errors.ts';

export interface RateLimit {
  readonly limit: number;
  readonly windowMs: number;
}

export const ADDRESS_LIMIT: RateLimit = { limit: 1200, windowMs: 60_000 };
export const CALLER_LIMIT: RateLimit = { limit: 600, windowMs: 60_000 };
export const MAX_TRACKED_KEYS = 100_000;

interface Window {
  start: number;
  count: number;
}

export class RateLimiter {
  readonly #windows = new Map<string, Window>();
  readonly #rule: RateLimit;
  readonly #maxKeys: number;

  constructor(rule: RateLimit, maxKeys: number = MAX_TRACKED_KEYS) {
    this.#rule = rule;
    this.#maxKeys = maxKeys;
  }

  /** Counts one request; null when it may go on, else the seconds until the window ends. */
  hit(key: string, now: number): number | null {
    let window = this.#windows.get(key);
    if (window === undefined || now - window.start >= this.#rule.windowMs) {
      if (window === undefined && this.#windows.size >= this.#maxKeys) {
        this.#sweep(now);
        if (this.#windows.size >= this.#maxKeys) return Math.ceil(this.#rule.windowMs / 1000);
      }
      window = { start: now, count: 0 };
      this.#windows.set(key, window);
    }
    window.count += 1;
    if (window.count <= this.#rule.limit) return null;
    return Math.max(1, Math.ceil((window.start + this.#rule.windowMs - now) / 1000));
  }

  /** Throws `rate_limited` with Retry-After. */
  check(key: string, now: number): void {
    const retryAfter = this.hit(key, now);
    if (retryAfter !== null) {
      throw new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(retryAfter) } });
    }
  }

  get size(): number {
    return this.#windows.size;
  }

  #sweep(now: number): void {
    for (const [key, window] of this.#windows) if (now - window.start >= this.#rule.windowMs) this.#windows.delete(key);
  }
}
