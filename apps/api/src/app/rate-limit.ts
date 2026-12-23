// Rate limit of the API (BUSINESS_LOGIC 12): a fixed window per key, in the memory of this process. Two keys per request: the address
// before anything is read (an IPv6 address counts by its /64, the block one subscriber gets), then the caller (user, token, agent) after
// authentication. Beside the window, a caller has a cap on requests running at once (`InFlightLimiter`), checked after authentication and
// before the body is read or a database connection is taken, so one caller cannot hold every connection of the pool. An anonymous caller
// counts by its address (`anon:` and `addressKey`); an agent or a heartbeat URL has a bucket of its own with a larger cap.
// The table is bounded and never scanned whole: the Map is kept in the order of window starts (a key whose window restarts is deleted and
// inserted again at the end), so expired windows are dropped from the front, and when the table is still full the OLDEST window is
// evicted. A flood of new addresses therefore costs constant time per request and cannot lock out anybody else.
//
// Deployment (Q-72 open, the values below are conservative parameters, each one an optional variable of config.ts):
// - Every limit lives in the memory of ONE process: the address and caller windows, the cap on running requests, and the heavy-read
//   gates of the audit module (T-150, `modules/audit/gate.ts`: one company export and two audit CSV exports at a time, a cooldown per
//   company after an export). With N processes behind a balancer, a client gets up to N times each of them; size the values (and the
//   database pool, `poolMax` of every process together) for that, or keep one API process per database until the limits are shared.
// - Behind a proxy or balancer, the address of every request is the proxy's: all clients share one address bucket. List the proxies in
//   TRUSTED_PROXIES (addresses or CIDR blocks); then X-Forwarded-For is read, and only from those addresses (Express `trust proxy`
//   with that list, never `true`). WebSocket upgrades do not pass Express; since T-172 the gateway keys them by the same rule
//   (`modules/ws/address.ts`: the forwarded client behind TRUSTED_PROXIES, else the socket address).
//   Without TRUSTED_PROXIES the process warns once when it apparently runs behind a proxy: HOST of this machine only at the start
//   (config.ts `proxyHint`), a forwarded header on a request at run time (`ForwardedHeaderWarning`).
// - Sign-up, verify-email resend and password forgot have a much smaller window of their own per client (modules/auth, T-434), keyed
//   by `requestAddressKey`, the same client as here, plus one per IPv6 /48 (`requestIpv6BlockKey`). Those tables use an overflow
//   window when full (`WhenFull`): a flood of new keys cannot evict, and so reset, windows that have not ended.
import { isIPv4, isIPv6 } from 'node:net';
import { ApiError } from './errors.ts';

export interface RateLimit {
  readonly limit: number;
  readonly windowMs: number;
}

export const ADDRESS_LIMIT: RateLimit = { limit: 1200, windowMs: 60_000 };
export const CALLER_LIMIT: RateLimit = { limit: 600, windowMs: 60_000 };
/**
 * Requests of one caller (a person, an API token, or an anonymous address) running at once in this process. PROVISIONAL: Q-72 is open.
 * It is above the pool (10 connections, config.ts) on purpose: requests over the pool wait in the queue of the pool (`acquireTimeoutMs`,
 * then 503 `unavailable`) instead of being refused, and the cap only stops one caller from filling that queue without end.
 */
export const CALLER_MAX_IN_FLIGHT = 16;
/**
 * Requests of one agent or one heartbeat URL (path token) at once. Larger and a bucket of its own: several workers of a customer ping
 * the same check at the same second (cron at :00), and a refused ping would open a false "missed heartbeat" incident.
 */
export const MACHINE_MAX_IN_FLIGHT = 32;
export const MAX_TRACKED_KEYS = 100_000;

interface Window {
  readonly start: number;
  count: number;
}

/**
 * What a limiter does with a NEW key while its table is full of windows that have not ended:
 * - `evict-oldest` (the foundation): the oldest window goes. Nobody is ever refused for lack of room, but a client that makes
 *   `maxKeys` new keys within one window resets the windows of the oldest keys, its own included.
 * - `{ overflowLimit }` (small windows of a module that someone may want to reset, T-434): no window that has not ended is ever dropped;
 *   while the table is full, every new key counts in ONE shared overflow window with `overflowLimit` (much larger than the limit of a key,
 *   so a full table slows new clients down instead of shutting them out). Known clients keep their own windows; clients new during such
 *   a flood share the overflow window until windows end and make room again.
 */
export type WhenFull = 'evict-oldest' | { readonly overflowLimit: number };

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

/**
 * The /48 around an IPv6 address (`2001:db8:1::/48`), the block a site usually gets: a coarser key beside the /64 of `addressKey`, so
 * that rotating through the /64s of one site does not give fresh windows. Null for IPv4 (also mapped into IPv6) and anything else.
 */
export function ipv6BlockKey(remote: string | undefined): string | null {
  if (remote === undefined || remote === '') return null;
  const address = remote.split('%')[0] ?? '';
  if (!isIPv6(address)) return null;
  const groups = ipv6Groups(address);
  if (groups === null) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return null;
  return `${groups.slice(0, 3).map((g) => g.toString(16)).join(':')}::/48`;
}

/** What the address of a request is read from: Express's `ip` when the request passed Express, and the socket. */
export interface AddressedRequest {
  readonly socket: { readonly remoteAddress?: string | undefined };
}

/**
 * The client address of an HTTP request: Express's `request.ip` (with TRUSTED_PROXIES the nearest address that is not a listed proxy)
 * when the request passed Express, else the socket address. The ONE reading of it: the address limit and the in-flight cap of the
 * foundation (bootstrap.ts) and the limits of modules (`requestAddressKey`) see the same client (T-450). An empty `ip` names no
 * client, so the socket address is taken, as for no `ip` at all (before T-450 the foundation alone made it the key 'unknown'). Express
 * gives an empty one only when a TRUSTED proxy forwards an empty entry.
 */
export function requestAddress(request: AddressedRequest): string | undefined {
  const ip: unknown = Reflect.get(request, 'ip');
  return typeof ip === 'string' && ip !== '' ? ip : request.socket.remoteAddress;
}

/**
 * The rate-limit key of the client of an HTTP request: `addressKey` (IPv6 by its /64) of the address the foundation sees. For limits of
 * a module on its own routes (T-434: the mail of sign-in), so that they see the same client.
 */
export function requestAddressKey(request: AddressedRequest): string {
  return addressKey(requestAddress(request));
}

/** `ipv6BlockKey` (the /48) of the same address; null for IPv4. */
export function requestIpv6BlockKey(request: AddressedRequest): string | null {
  return ipv6BlockKey(requestAddress(request));
}

/** The in-flight key of an anonymous caller: `anon:` and the key of its address, the same bucket for every route it calls. */
export function anonymousInFlightKey(remote: string | undefined): string {
  return `anon:${addressKey(remote)}`;
}

/**
 * Warns ONCE per process when a request carries X-Forwarded-For or Forwarded while no proxy is trusted (TRUSTED_PROXIES empty): the API
 * apparently runs behind a proxy, and every client then shares the proxy's address bucket. Any client may send the header itself, so it
 * is only a hint; the header is never read for an address and never logged. With trusted proxies it never warns.
 */
export class ForwardedHeaderWarning {
  #pending: boolean;
  readonly #warn: () => void;

  constructor(trustedProxies: readonly string[], warn: () => void) {
    this.#pending = trustedProxies.length === 0;
    this.#warn = warn;
  }

  observe(headers: Readonly<Record<string, string | readonly string[] | undefined>>): void {
    if (!this.#pending) return;
    if (headers['x-forwarded-for'] === undefined && headers['forwarded'] === undefined) return;
    this.#pending = false;
    this.#warn();
  }
}

export class RateLimiter {
  /** In the order of window starts: the first entry has the oldest window. */
  readonly #windows = new Map<string, Window>();
  readonly #rule: RateLimit;
  readonly #maxKeys: number;
  readonly #whenFull: WhenFull;
  /** The shared window of new keys while the table is full (`overflow` only). */
  #overflow: Window | null = null;

  constructor(rule: RateLimit, maxKeys: number = MAX_TRACKED_KEYS, whenFull: WhenFull = 'evict-oldest') {
    this.#rule = rule;
    this.#maxKeys = maxKeys;
    this.#whenFull = whenFull;
  }

  /** Counts one request; null when it may go on, else the seconds until the window ends. Constant time (amortised). */
  hit(key: string, now: number): number | null {
    let window = this.#windows.get(key);
    if (window === undefined || now - window.start >= this.#rule.windowMs) {
      if (window !== undefined) this.#windows.delete(key);
      this.#dropExpired(now);
      if (this.#windows.size >= this.#maxKeys) {
        if (this.#whenFull !== 'evict-oldest') return this.#count(this.#overflowAt(now), this.#whenFull.overflowLimit, now);
        this.#evictOldest();
      }
      window = { start: now, count: 0 };
      this.#windows.set(key, window);
    }
    return this.#count(window, this.#rule.limit, now);
  }

  /**
   * Whether the next `hit` of the key would be refused, WITHOUT counting or storing anything: the seconds until its window ends when its
   * window (or, for a key not in a full `overflowLimit` table, the overflow window) is already spent, else null.
   */
  peek(key: string, now: number): number | null {
    const window = this.#windows.get(key);
    if (window !== undefined && now - window.start < this.#rule.windowMs) return this.#spent(window, this.#rule.limit, now);
    const overflow = this.#overflow;
    if (this.#whenFull === 'evict-oldest' || window !== undefined || this.#windows.size < this.#maxKeys || overflow === null) return null;
    // Expired windows would make room on the next hit; only a table full of live ones sends a new key to the overflow window.
    const oldest = this.#windows.values().next();
    if (oldest.done === true || now - oldest.value.start >= this.#rule.windowMs || now - overflow.start >= this.#rule.windowMs) return null;
    return this.#spent(overflow, this.#whenFull.overflowLimit, now);
  }

  #spent(window: Window, limit: number, now: number): number | null {
    return window.count < limit ? null : Math.max(1, Math.ceil((window.start + this.#rule.windowMs - now) / 1000));
  }

  #count(window: Window, limit: number, now: number): number | null {
    window.count += 1;
    if (window.count <= limit) return null;
    return Math.max(1, Math.ceil((window.start + this.#rule.windowMs - now) / 1000));
  }

  #overflowAt(now: number): Window {
    if (this.#overflow === null || now - this.#overflow.start >= this.#rule.windowMs) this.#overflow = { start: now, count: 0 };
    return this.#overflow;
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

/**
 * Requests running at once per caller key. `acquire` throws `rate_limited` when the caller is at its cap, else returns the release
 * function, which counts once however often it is called. Only keys with a running request are kept, so the table is bounded by the
 * requests in flight.
 */
export class InFlightLimiter {
  readonly #running = new Map<string, number>();
  readonly #max: number;

  constructor(max: number = CALLER_MAX_IN_FLIGHT) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('the in-flight cap must be a positive integer');
    this.#max = max;
  }

  acquire(key: string): () => void {
    const running = this.#running.get(key) ?? 0;
    if (running >= this.#max) {
      throw new ApiError('rate_limited', 'too many requests at once, try again later', { headers: { 'retry-after': '1' } });
    }
    this.#running.set(key, running + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const now = (this.#running.get(key) ?? 1) - 1;
      if (now <= 0) this.#running.delete(key);
      else this.#running.set(key, now);
    };
  }

  /** Requests of the key running now. */
  running(key: string): number {
    return this.#running.get(key) ?? 0;
  }

  /** Keys with a running request. */
  get size(): number {
    return this.#running.size;
  }
}

/**
 * The in-flight caps of this process, ONE pair per process (T-281): the foundation gate takes its slots from it, and a module that
 * caps a path of its own outside the pipeline injects the same pair (IN_FLIGHT), so a caller never gets a second cap there.
 * `callers`: people, API tokens, anonymous addresses (`anonymousInFlightKey`); `machines`: agents and heartbeat URLs.
 */
export interface InFlightLimits {
  readonly callers: InFlightLimiter;
  readonly machines: InFlightLimiter;
}
