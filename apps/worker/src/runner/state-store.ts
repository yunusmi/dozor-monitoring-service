// Checker state between runs (T-195): what the last run of a check, environment and location left for the next one (RabbitMQ
// no_consumers timers, the Redis between_runs hit-rate baseline, k8s restart counts, the node CPU sample).
//
// Shared. The state is kept in Redis under the key of the run without its slot (company, check, environment, location), so the next run
// finds it on whichever worker of the location it lands, and after a restart. The company is part of the key: tenants never share an
// entry. An entry lives `ttlMs` (default 25 h: the checkers ignore a state older than 24 h, see maxStateGapMs in checks/rules.ts).
//
// Ordered. An entry carries the slot of the run that wrote it. A write of an older slot never replaces a newer one (a slow run of slot N
// finishing after the run of slot N+1 on another worker); the compare and the write are one Lua script.
//
// Untrusted on read. Another worker, an older or a newer version may have written the entry. At most MAX_VALUE_BYTES are read
// (GETRANGE), then the format, the JSON, its depth, the envelope and the kind are checked; anything else is dropped and logged, never
// thrown. The checkers check what they get once more (digests of the source, gaps).
//
// Bounded. A state over MAX_STATE_BYTES of JSON or nested deeper than MAX_STATE_DEPTH is not kept: the entry is replaced by an empty one
// (the next run starts without a baseline, as in T-171) and `runner.state_dropped` is logged. The copy in the process keeps at most
// `maxEntries` entries; the oldest goes first, logged as `runner.state_evicted` with a count, at most once per `logEveryMs`.
//
// Redis unavailable (an error, or no answer within `timeoutMs`). The store works per process, as in T-171: every write is also kept in
// the process, and a read takes the newer (by slot) of Redis and the process copy. After a failure Redis is left alone for
// `retryAfterMs`, `runner.state_store_unavailable` is logged at most once per `logEveryMs`, and `runner.state_store_recovered` once when
// it answers again. A run never fails because of the store and never waits longer than `timeoutMs` per call.
//
// Logs name the check, the kind and a reason; never the state (it holds digests of addresses and queue names).
import { z } from 'zod';
import { CLOUD_KINDS, type CloudKind } from '../checks/task.ts';
import type { Logger } from '../logger.ts';

/** JSON of one state, at most. */
export const MAX_STATE_BYTES = 64 * 1024;
/** Nesting of one state, at most (the checkers' states are 5 levels deep). */
export const MAX_STATE_DEPTH = 16;
/** One value in Redis, at most: the state and its envelope. A read never takes more. */
export const MAX_VALUE_BYTES = MAX_STATE_BYTES + 256;
/** States kept in the process, by default. */
export const MAX_LOCAL_STATES = 10_000;
/** Lifetime of an entry, by default: past the longest gap a checker accepts (24 h). */
export const STATE_TTL_MS = 25 * 60 * 60_000;
/** An entry whose slot is this far ahead of a write is not believed (a broken clock or writer) and is replaced. */
export const MAX_SLOT_AHEAD_MS = 24 * 60 * 60_000;

/** Where a run's state belongs: the run key without the slot. */
export interface StateKey {
  readonly orgId: string;
  readonly checkId: string;
  readonly envId: string;
  readonly location: string;
}

/** What a run left. `slotAt` is the slot of the run (RunJob.slotAt): it orders the writes. */
export interface StateWrite {
  readonly kind: CloudKind;
  readonly slotAt: number;
  /** null or undefined: nothing new, the state there is stays. */
  readonly state: unknown;
}

export interface CheckerStateStore {
  /** The state the last run of `key` left for a check of `kind`; null when there is none. Never throws. */
  get(key: StateKey, kind: CloudKind): Promise<unknown>;
  /** Keeps what a run left. Never throws. */
  put(key: StateKey, write: StateWrite): Promise<void>;
}

/** The Redis commands the store needs; an ioredis client has them. */
export interface StateRedis {
  getrange(key: string, start: number, end: number): Promise<string>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface StateStoreOptions {
  readonly logger: Logger;
  /** Prefix of the Redis keys; default `dozor:`. */
  readonly prefix?: string;
  readonly ttlMs?: number;
  /** Longest wait for one Redis call; default 500 ms. */
  readonly timeoutMs?: number;
  /** Pause after a Redis failure; default 5 s. */
  readonly retryAfterMs?: number;
  /** One log line of a kind per this period, at most; default 60 s. */
  readonly logEveryMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

// KEYS[1] the entry; ARGV: slot of the write, the value, ttl ms, the latest slot of an entry that is believed.
// An entry of a newer, believable slot stays; anything else (none, older, the same slot, unreadable, too far ahead) is replaced.
export const WRITE_SCRIPT = [
  "local cur = redis.call('GET', KEYS[1])",
  'if cur then',
  "  local slot = tonumber(string.match(cur, '^(%d+)|'))",
  '  if slot and slot > tonumber(ARGV[1]) and slot <= tonumber(ARGV[4]) then return 0 end',
  'end',
  "redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])",
  'return 1',
].join('\n');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCATION = /^[a-z0-9][a-z0-9:-]{0,63}$/;
const PREFIX = /^[A-Za-z0-9:_-]{0,64}$/;
const VALUE = /^(\d{1,16})\|/;

const Envelope = z.object({
  v: z.literal(1),
  kind: z.enum(CLOUD_KINDS),
  slot_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  state: z.unknown().refine((state) => state !== null && state !== undefined),
});

/** One entry: `state` null is an emptied entry (the state was dropped), whose kind may be unknown. */
interface Entry {
  readonly kind: CloudKind | null;
  readonly slotAt: number;
  readonly state: unknown;
}

interface LocalEntry extends Entry {
  readonly savedAt: number;
}

type Encoded = { readonly ok: true; readonly json: string } | { readonly ok: false; readonly reason: 'size' | 'depth' | 'unserialisable' };

class StoreTimeout extends Error {
  constructor() {
    super('state store timeout');
    this.name = 'StoreTimeout';
  }
}

/** True when no array or object in `value` is nested deeper than `max` (iterative: a deep value cannot overflow the stack). */
export function withinDepth(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [item, depth] = next;
    if (typeof item !== 'object' || item === null) continue;
    if (depth >= max) return false;
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push([child, depth + 1]);
  }
  return true;
}

function encodeState(state: unknown): Encoded {
  let json: string | undefined;
  try {
    json = JSON.stringify(state);
  } catch {
    return { ok: false, reason: 'unserialisable' };
  }
  if (typeof json !== 'string') return { ok: false, reason: 'unserialisable' };
  if (Buffer.byteLength(json, 'utf8') > MAX_STATE_BYTES) return { ok: false, reason: 'size' };
  if (!withinDepth(state, MAX_STATE_DEPTH)) return { ok: false, reason: 'depth' };
  return { ok: true, json };
}

type Decoded = { readonly ok: true; readonly entry: Entry | null } | { readonly ok: false; readonly reason: string };

/** An entry read from Redis: '' is none, `<slot>|` an emptied entry, `<slot>|<envelope>` a state. */
export function decodeValue(value: string): Decoded {
  if (value === '') return { ok: true, entry: null };
  if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) return { ok: false, reason: 'size' };
  const head = VALUE.exec(value);
  if (head === null) return { ok: false, reason: 'format' };
  const slotAt = Number(head[1]);
  if (!Number.isSafeInteger(slotAt)) return { ok: false, reason: 'format' };
  const body = value.slice(head[0].length);
  // emptied: no state, but its slot still orders it against an older copy
  if (body === '') return { ok: true, entry: { kind: null, slotAt, state: null } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'json' };
  }
  // the state sits one level below the envelope
  if (!withinDepth(parsed, MAX_STATE_DEPTH + 1)) return { ok: false, reason: 'depth' };
  const envelope = Envelope.safeParse(parsed);
  if (!envelope.success) return { ok: false, reason: 'shape' };
  if (envelope.data.slot_at !== slotAt) return { ok: false, reason: 'slot' };
  return { ok: true, entry: { kind: envelope.data.kind, slotAt, state: envelope.data.state } };
}

function positive(name: string, value: number | undefined, fallback: number, max: number): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < 1 || chosen > max) throw new RangeError(`state store: ${name} must be an integer in 1..${max}`);
  return chosen;
}

class CheckerStates implements CheckerStateStore {
  readonly #redis: StateRedis | null;
  readonly #logger: Logger;
  readonly #prefix: string;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #retryAfterMs: number;
  readonly #logEveryMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #local = new Map<string, LocalEntry>();
  #downUntil = Number.NEGATIVE_INFINITY;
  #down = false;
  #outageLoggedAt = Number.NEGATIVE_INFINITY;
  #evicted = 0;
  #evictionLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(redis: StateRedis | null, options: StateStoreOptions) {
    const prefix = options.prefix ?? 'dozor:';
    checkStatePrefix(prefix);
    this.#redis = redis;
    this.#logger = options.logger;
    this.#prefix = prefix;
    this.#ttlMs = positive('ttlMs', options.ttlMs, STATE_TTL_MS, 7 * 24 * 60 * 60_000);
    this.#timeoutMs = positive('timeoutMs', options.timeoutMs, 500, 60_000);
    this.#retryAfterMs = positive('retryAfterMs', options.retryAfterMs, 5_000, 60 * 60_000);
    this.#logEveryMs = positive('logEveryMs', options.logEveryMs, 60_000, 24 * 60 * 60_000);
    this.#maxEntries = positive('maxEntries', options.maxEntries, MAX_LOCAL_STATES, 1_000_000);
    this.#now = options.now ?? Date.now;
  }

  async get(key: StateKey, kind: CloudKind): Promise<unknown> {
    const name = this.#name(key, kind);
    if (name === null) return null;
    let local = this.#localEntry(name);
    let remote: Entry | null = null;
    const redis = this.#redis;
    if (redis !== null && this.#available()) {
      try {
        const value = await this.#bounded(() => redis.getrange(name, 0, MAX_VALUE_BYTES));
        this.#succeeded();
        const decoded = typeof value === 'string' ? decodeValue(value) : ({ ok: false, reason: 'format' } as const);
        if (decoded.ok) remote = decoded.entry;
        else this.#logger.warn('runner.state_invalid', { checkId: key.checkId, kind, reason: decoded.reason });
      } catch (error) {
        this.#failed('read', error, key.checkId, kind);
      }
    }
    // an entry more than a day ahead of this clock is not believed (a broken clock or writer), here or in Redis
    const latest = this.#now() + MAX_SLOT_AHEAD_MS;
    if (remote !== null && remote.slotAt > latest) {
      this.#logger.warn('runner.state_invalid', { checkId: key.checkId, kind, reason: 'ahead' });
      remote = null;
    }
    if (local !== undefined && local.slotAt > latest) {
      this.#logger.warn('runner.state_invalid', { checkId: key.checkId, kind, reason: 'ahead' });
      this.#local.delete(name);
      local = undefined;
    }
    // the newer slot wins; on a tie Redis (what every worker sees)
    const chosen = remote !== null && (local === undefined || remote.slotAt >= local.slotAt) ? remote : (local ?? null);
    if (chosen === null || chosen.state === null) return null;
    if (chosen.kind !== kind) {
      // the check's kind changed: a state of another checker means nothing to this one
      this.#logger.warn('runner.state_invalid', { checkId: key.checkId, kind, reason: 'kind' });
      return null;
    }
    return chosen.state;
  }

  async put(key: StateKey, write: StateWrite): Promise<void> {
    const { kind, slotAt, state } = write;
    if (state === null || state === undefined) return;
    const name = this.#name(key, kind);
    if (name === null) return;
    if (!Number.isSafeInteger(slotAt) || slotAt < 0) {
      this.#logger.warn('runner.state_dropped', { checkId: key.checkId, kind, reason: 'slot' });
      return;
    }
    const encoded = encodeState(state);
    if (!encoded.ok) this.#logger.warn('runner.state_dropped', { checkId: key.checkId, kind, reason: encoded.reason });
    // what the next run gets is the JSON of the state, from Redis or from here alike
    this.#keepLocal(name, { kind, slotAt, state: encoded.ok ? (JSON.parse(encoded.json) as unknown) : null, savedAt: this.#now() });
    const redis = this.#redis;
    if (redis === null || !this.#available()) return;
    const value = encoded.ok ? `${slotAt}|{"v":1,"kind":${JSON.stringify(kind)},"slot_at":${slotAt},"state":${encoded.json}}` : `${slotAt}|`;
    try {
      await this.#bounded(() => redis.eval(WRITE_SCRIPT, 1, name, slotAt, value, this.#ttlMs, slotAt + MAX_SLOT_AHEAD_MS));
      this.#succeeded();
    } catch (error) {
      this.#failed('write', error, key.checkId, kind);
    }
  }

  #name(key: StateKey, kind: CloudKind): string | null {
    if (UUID.test(key.orgId) && UUID.test(key.checkId) && UUID.test(key.envId) && LOCATION.test(key.location))
      return `${this.#prefix}state:${key.orgId}/${key.checkId}/${key.envId}/${key.location}`;
    this.#logger.warn('runner.state_key_invalid', { kind });
    return null;
  }

  #localEntry(name: string): LocalEntry | undefined {
    const entry = this.#local.get(name);
    if (entry === undefined) return undefined;
    if (this.#now() - entry.savedAt < this.#ttlMs) return entry;
    this.#local.delete(name);
    return undefined;
  }

  #keepLocal(name: string, entry: LocalEntry): void {
    const current = this.#localEntry(name);
    // as WRITE_SCRIPT: a newer slot stays unless it is too far ahead to be believed
    if (current !== undefined && current.slotAt > entry.slotAt && current.slotAt <= entry.slotAt + MAX_SLOT_AHEAD_MS) return;
    // delete first: the map keeps the order of insertion, and the oldest write goes first
    this.#local.delete(name);
    this.#local.set(name, entry);
    if (this.#local.size <= this.#maxEntries) return;
    const oldest = this.#local.keys().next();
    if (oldest.done === true) return;
    this.#local.delete(oldest.value);
    this.#evicted += 1;
    const now = this.#now();
    if (now - this.#evictionLoggedAt >= this.#logEveryMs) {
      this.#logger.warn('runner.state_evicted', { count: this.#evicted, maxEntries: this.#maxEntries });
      this.#evicted = 0;
      this.#evictionLoggedAt = now;
    }
  }

  #available(): boolean {
    return this.#now() >= this.#downUntil;
  }

  #succeeded(): void {
    if (!this.#down) return;
    this.#down = false;
    this.#logger.info('runner.state_store_recovered', {});
  }

  #failed(op: 'read' | 'write', error: unknown, checkId: string, kind: CloudKind): void {
    // Redis answered with an error (a key of another type, out of memory): a fault of this entry, not an outage of every check
    if (error instanceof Error && error.name === 'ReplyError') {
      this.#logger.warn('runner.state_invalid', { checkId, kind, reason: 'reply', op });
      return;
    }
    const now = this.#now();
    this.#downUntil = now + this.#retryAfterMs;
    this.#down = true;
    if (now - this.#outageLoggedAt < this.#logEveryMs) return;
    this.#outageLoggedAt = now;
    // the name only: a driver message may carry the address of the server
    this.#logger.warn('runner.state_store_unavailable', { op, reason: error instanceof Error ? error.name : typeof error, retryAfterMs: this.#retryAfterMs });
  }

  /** The call, or a StoreTimeout after timeoutMs. A late answer or error of the call is ignored. */
  async #bounded<T>(call: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    // a call that throws instead of rejecting becomes a rejection; race handles a late rejection of the call
    const work = Promise.resolve().then(call);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StoreTimeout()), this.#timeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Throws a RangeError when `prefix` cannot be the prefix of the state keys (call it before anything is created). */
export function checkStatePrefix(prefix: string): void {
  if (!PREFIX.test(prefix)) throw new RangeError('state store: prefix must match [A-Za-z0-9:_-]{0,64}');
}

/** How long closeStateRedis waits for QUIT by default. */
export const QUIT_TIMEOUT_MS = 1_000;

/** Ends a Redis client: QUIT (pending replies are read) within `timeoutMs`, else, or when it fails, the socket is closed. Never throws. */
export async function closeStateRedis(redis: { quit(): Promise<unknown>; disconnect(): void }, timeoutMs = QUIT_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const quit = Promise.resolve()
    .then(() => redis.quit())
    .then(() => true);
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  let quitted = false;
  try {
    quitted = await Promise.race([quit, late]);
  } catch {
    // QUIT refused (no connection, no offline queue): the socket is closed below
  } finally {
    clearTimeout(timer);
  }
  if (!quitted) redis.disconnect();
}

/** The state of this process only (T-171): for a worker without Redis and for tests. */
export function memoryStateStore(options: StateStoreOptions): CheckerStateStore {
  return new CheckerStates(null, options);
}

/** The state shared through Redis by every worker, with the process copy when Redis is not there. */
export function redisStateStore(redis: StateRedis, options: StateStoreOptions): CheckerStateStore {
  return new CheckerStates(redis, options);
}
