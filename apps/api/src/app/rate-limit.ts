// Rate limit of the API (BUSINESS_LOGIC 12): a fixed window per key, in the memory of this process. Two keys per request: the address
// before anything is read (an IPv6 address counts by its /64, the block one subscriber gets), then the caller (user, token, agent) after
// authentication.
// The table is bounded and never scanned whole: the Map is kept in the order of window starts (a key whose window restarts is deleted and
// inserted again at the end), so expired windows are dropped from the front, and when the table is still full the OLDEST window is
// evicted. A flood of new addresses therefore costs constant time per request and cannot lock out anybody else.
// Values are parameters (no product decision yet); behind a proxy the address is the proxy's unless Express trusts it (deployment).
import { isIPv4, isIPv6 } from 'node:net';
import { ApiError } from './errors.ts';

export interface RateLimit {
  readonly limit: number;
  readonly windowMs: number;
}

export const ADDRESS_LIMIT: RateLimit = { limit: 1200, windowMs: 60_000 };
export const CALLER_LIMIT: RateLimit = { limit: 600, windowMs: 60_000 };
export const MAX_TRACKED_KEYS = 100_000;

interface Window {
  readonly start: number;
  count: number;
}

/** The 8 groups of an IPv6 address as numbers, or null. */
function ipv6Groups(address: string): number[] | null {
  const [head = '', tail, ...rest] = address.split('::');
  if (rest.length > 0) return null;
  const part = (text: string): string[] => (text === '' ? [] : text.split(':'));
  let left = part(head);
  let right = tail === undefined ? [] : part(tail);
  // An embedded IPv4 address at the end (::ffff:192.0.2.1) is two groups.
  const last = (tail === undefined ? left : right).at(-1);
  if (last !== undefined && isIPv4(last)) {
    const [a = 0, b = 0, c = 0, d = 0] = last.split('.').map(Number);
    const groups = [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
    if (tail === undefined) left = [...left.slice(0, -1), ...groups];
    else right = [...right.slice(0, -1), ...groups];
  }
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  return [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right].map((group) => Number.parseInt(group, 16));
}

/**
 * The rate-limit key of a remote address: IPv4 as it is (also when mapped into IPv6), IPv6 by its /64. Anything else is one key
 * of its own ('unknown').
 */
export function addressKey(remote: string | undefined): string {
  if (remote === undefined || remote === '') return 'unknown';
  const address = remote.split('%')[0] ?? '';
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return 'unknown';
  const groups = ipv6Groups(address);
  if (groups === null) return 'unknown';
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const [hi = 0, lo = 0] = groups.slice(6);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

export class RateLimiter {
  /** In the order of window starts: the first entry has the oldest window. */
  readonly #windows = new Map<string, Window>();
  readonly #rule: RateLimit;
  readonly #maxKeys: number;

  constructor(rule: RateLimit, maxKeys: number = MAX_TRACKED_KEYS) {
    this.#rule = rule;
    this.#maxKeys = maxKeys;
  }

  /** Counts one request; null when it may go on, else the seconds until the window ends. Constant time (amortised). */
  hit(key: string, now: number): number | null {
    let window = this.#windows.get(key);
    if (window === undefined || now - window.start >= this.#rule.windowMs) {
      if (window !== undefined) this.#windows.delete(key);
      this.#dropExpired(now);
      if (this.#windows.size >= this.#maxKeys) this.#evictOldest();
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

  /** Expired windows are at the front; each is removed once, so the cost is amortised over the inserts. */
  #dropExpired(now: number): void {
    for (const [key, window] of this.#windows) {
      if (now - window.start < this.#rule.windowMs) return;
      this.#windows.delete(key);
    }
  }

  #evictOldest(): void {
    const oldest = this.#windows.keys().next();
    if (oldest.done !== true) this.#windows.delete(oldest.value);
  }
}
