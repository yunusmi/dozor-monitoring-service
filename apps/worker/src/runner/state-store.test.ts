// The checker state store: shared between workers through Redis (here a fake with the semantics of WRITE_SCRIPT), ordered by slot,
// bounded, untrusted on read, and per process while Redis is away.
import type { Redis } from 'ioredis';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Logger } from '../logger.ts';
import {
  type CheckerStateStore,
  checkStatePrefix,
  closeStateRedis,
  decodeValue,
  MAX_SLOT_AHEAD_MS,
  MAX_STATE_BYTES,
  MAX_STATE_DEPTH,
  MAX_VALUE_BYTES,
  memoryStateStore,
  QUIT_TIMEOUT_MS,
  redisStateStore,
  type StateKey,
  type StateRedis,
  type StateStoreOptions,
  STATE_TTL_MS,
  withinDepth,
  WRITE_SCRIPT,
} from './state-store.ts';

const ORG = '00000000-0000-7000-8000-000000000001';
const OTHER_ORG = '00000000-0000-7000-8000-00000000000a';
const CHECK = '00000000-0000-7000-8000-000000000002';
const ENV = '00000000-0000-7000-8000-000000000003';
const KEY: StateKey = { orgId: ORG, checkId: CHECK, envId: ENV, location: 'fra' };
const NAME = `dozor:state:${ORG}/${CHECK}/${ENV}/fra`;
// in the past of the real clock: the stores without a clock of their own use Date.now()
const SLOT = 1_700_000_000_000;
const DAY = 24 * 60 * 60_000;

interface Line {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

function recordingLogger(): Logger & { readonly lines: Line[]; events(): string[] } {
  const lines: Line[] = [];
  return {
    lines,
    events: () => lines.map((line) => line.event),
    info: (event, fields = {}) => lines.push({ level: 'info', event, fields }),
    warn: (event, fields = {}) => lines.push({ level: 'warn', event, fields }),
    error: (event, _error, fields = {}) => lines.push({ level: 'error', event, fields }),
  };
}

class Clock {
  at = SLOT + 60_000;
  readonly now = (): number => this.at;
}

type Mode = 'ok' | 'error' | 'reply' | 'hang' | 'late-error' | 'throw';

/** What ioredis rejects with when Redis answers with an error (WRONGTYPE, OOM). */
class ReplyError extends Error {
  constructor() {
    super('WRONGTYPE Operation against a key holding the wrong kind of value');
    this.name = 'ReplyError';
  }
}

/** Redis with GETRANGE and the WRITE_SCRIPT, keys expiring on the test clock. */
class FakeRedis implements StateRedis {
  readonly values = new Map<string, { value: string; until: number }>();
  readonly calls: string[] = [];
  readonly scripts: string[] = [];
  mode: Mode = 'ok';
  constructor(readonly clock: Clock) {}

  raw(key: string): string | undefined {
    const held = this.values.get(key);
    if (held === undefined || held.until <= this.clock.at) return undefined;
    return held.value;
  }

  plant(key: string, value: string, ttlMs = 60_000): void {
    this.values.set(key, { value, until: this.clock.at + ttlMs });
  }

  #answer<T>(value: () => T): Promise<T> {
    switch (this.mode) {
      case 'ok':
        return Promise.resolve().then(value);
      case 'error':
        return Promise.reject(new Error('connect ECONNREFUSED 10.0.0.9:6379'));
      case 'reply':
        return Promise.reject(new ReplyError());
      case 'hang':
        return new Promise<T>(() => undefined);
      case 'late-error':
        return new Promise<T>((_, reject) => setTimeout(() => reject(new Error('late')), 30));
      case 'throw':
        throw new Error('client closed');
    }
  }

  getrange(key: string, start: number, end: number): Promise<string> {
    this.calls.push(`getrange ${key} ${start} ${end}`);
    return this.#answer(() => Buffer.from(this.raw(key) ?? '', 'utf8').subarray(start, end + 1).toString('utf8'));
  }

  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> {
    this.calls.push(`eval ${String(args[0])}`);
    this.scripts.push(`${numkeys} ${script}`);
    return this.#answer(() => {
      const [key = '', slot = '', value = '', ttl = '', ahead = ''] = args.map(String);
      const current = this.raw(key);
      const held = current === undefined ? null : /^(\d+)\|/.exec(current);
      if (held !== null && Number(held[1]) > Number(slot) && Number(held[1]) <= Number(ahead)) return 0;
      this.values.set(key, { value, until: this.clock.at + Number(ttl) });
      return 1;
    });
  }
}

interface World {
  readonly clock: Clock;
  readonly redis: FakeRedis;
  readonly logger: ReturnType<typeof recordingLogger>;
  readonly worker: (options?: Partial<StateStoreOptions>) => CheckerStateStore;
}

function world(): World {
  const clock = new Clock();
  const redis = new FakeRedis(clock);
  const logger = recordingLogger();
  return { clock, redis, logger, worker: (options = {}) => redisStateStore(redis, { logger, now: clock.now, ...options }) };
}

const rabbit = (since: number, seen: number): unknown => ({ target: 'digest-of-target', queues: [{ queue: 'digest-of-queue', since_ms: since, seen_ms: seen }] });
const envelope = (slot: number, body: unknown, kind = 'rabbitmq'): string => `${slot}|${JSON.stringify({ v: 1, kind, slot_at: slot, state: body })}`;
const nested = (levels: number): unknown => {
  let value: unknown = 1;
  for (let i = 0; i < levels; i += 1) value = [value];
  return value;
};

describe('the Redis client', () => {
  it('an ioredis client is a StateRedis', () => {
    expectTypeOf<Redis>().toExtend<StateRedis>();
  });
});

describe('shared between workers', () => {
  it('two workers alternating the runs of one check keep the no_consumers timer', async () => {
    const { worker, clock } = world();
    const a = worker();
    const b = worker();
    const since = clock.at;
    // run 1 on A: the queue has no consumers since now
    expect(await a.get(KEY, 'rabbitmq')).toBeNull();
    await a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT, state: rabbit(since, clock.at) });
    // run 2 on B starts from the timer of A
    clock.at += 30_000;
    expect(await b.get(KEY, 'rabbitmq')).toEqual(rabbit(since, since));
    await b.put(KEY, { kind: 'rabbitmq', slotAt: SLOT + 30_000, state: rabbit(since, clock.at) });
    // run 3 on A gets the newer state of B, not its own older copy
    clock.at += 30_000;
    expect(await a.get(KEY, 'rabbitmq')).toEqual(rabbit(since, since + 30_000));
  });

  it('a restarted worker (an empty process) starts from the state in Redis', async () => {
    const { worker } = world();
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { source: 'digest', hits: 10, misses: 2 } });
    expect(await worker().get(KEY, 'redis')).toEqual({ source: 'digest', hits: 10, misses: 2 });
  });

  it('keys the entry like the run (org, check, env, location) under the prefix, with the TTL', async () => {
    const { worker, redis, clock } = world();
    await worker({ prefix: 'it:t195:' }).put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    const name = `it:t195:state:${ORG}/${CHECK}/${ENV}/fra`;
    expect([...redis.values.keys()]).toEqual([name]);
    expect(redis.values.get(name)?.until).toBe(clock.at + STATE_TTL_MS);
    expect(redis.raw(name)).toBe(`${SLOT}|{"v":1,"kind":"redis","slot_at":${SLOT},"state":{"hits":1}}`);
    expect(redis.scripts).toEqual([`1 ${WRITE_SCRIPT}`]);
  });

  it('never gives one company, environment or location the state of another', async () => {
    const { worker } = world();
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    const other = worker();
    expect(await other.get({ ...KEY, orgId: OTHER_ORG }, 'redis')).toBeNull();
    expect(await other.get({ ...KEY, envId: OTHER_ORG }, 'redis')).toBeNull();
    expect(await other.get({ ...KEY, checkId: OTHER_ORG }, 'redis')).toBeNull();
    expect(await other.get({ ...KEY, location: 'hel' }, 'redis')).toBeNull();
    expect(await other.get(KEY, 'redis')).toEqual({ hits: 1 });
  });

  it('an entry expires after its TTL, in Redis and in the process', async () => {
    const { worker, clock } = world();
    const a = worker({ ttlMs: 60_000 });
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    clock.at += 59_999;
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
    expect(await worker({ ttlMs: 60_000 }).get(KEY, 'redis')).toEqual({ hits: 1 });
    clock.at += 1;
    expect(await a.get(KEY, 'redis')).toBeNull();
    expect(await worker({ ttlMs: 60_000 }).get(KEY, 'redis')).toBeNull();
  });

  it('a state of another kind is not handed over', async () => {
    const { worker, logger } = world();
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await worker().get(KEY, 'rabbitmq')).toBeNull();
    expect(logger.lines).toContainEqual({ level: 'warn', event: 'runner.state_invalid', fields: { checkId: CHECK, kind: 'rabbitmq', reason: 'kind' } });
  });

  it('a run without a new state (null, undefined) keeps the one there is and writes nothing', async () => {
    const { worker, redis } = world();
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    const calls = redis.calls.length;
    await a.put(KEY, { kind: 'redis', slotAt: SLOT + 1, state: null });
    await a.put(KEY, { kind: 'redis', slotAt: SLOT + 2, state: undefined });
    expect(redis.calls).toHaveLength(calls);
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 1 });
  });

  it('hands over the JSON of the state (as Redis would)', async () => {
    const store = memoryStateStore({ logger: recordingLogger() });
    await store.put(KEY, { kind: 'k8s', slotAt: SLOT, state: { a: undefined, b: [1, undefined], c: 'x' } });
    expect(await store.get(KEY, 'k8s')).toStrictEqual({ b: [1, null], c: 'x' });
  });
});

describe('ordered by slot', () => {
  it('a slow run of an older slot finishing later never replaces the newer state', async () => {
    const { worker } = world();
    const a = worker();
    const b = worker();
    await b.put(KEY, { kind: 'redis', slotAt: SLOT + 30_000, state: { hits: 2 } });
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 2 });
    // A's own copy of the older slot loses against Redis
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 2 });
  });

  it('the process copy keeps the newer slot too', async () => {
    const store = memoryStateStore({ logger: recordingLogger() });
    await store.put(KEY, { kind: 'redis', slotAt: SLOT + 1, state: { hits: 2 } });
    await store.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await store.get(KEY, 'redis')).toEqual({ hits: 2 });
  });

  it('the same slot again (a redelivery) replaces the entry', async () => {
    const { worker } = world();
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 3 } });
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 3 });
  });

  it('on a tie of slots the entry in Redis wins over the process copy', async () => {
    const { worker } = world();
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 3 } });
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 3 });
  });

  it('an entry whose slot is more than a day ahead is not believed and is replaced', async () => {
    const { worker, redis } = world();
    redis.plant(NAME, envelope(SLOT + MAX_SLOT_AHEAD_MS, { hits: 9 }, 'redis'));
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 9 });
    redis.plant(NAME, envelope(SLOT + MAX_SLOT_AHEAD_MS + 1, { hits: 9 }, 'redis'));
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 1 });
  });

  it('one store that once kept a slot more than a day ahead neither serves it nor refuses the next writes', async () => {
    for (const make of [(w: World) => w.worker(), (w: World) => memoryStateStore({ logger: w.logger, now: w.clock.now })]) {
      const w = world();
      const store = make(w);
      const now = w.clock.at;
      // the process copy replaces an entry too far ahead (no read in between)
      await store.put(KEY, { kind: 'redis', slotAt: now + 2 * DAY, state: { broken: true } });
      await store.put(KEY, { kind: 'redis', slotAt: now, state: { hits: 1 } });
      expect(await store.get(KEY, 'redis')).toEqual({ hits: 1 });
      // and a read does not serve it
      await store.put(KEY, { kind: 'redis', slotAt: now + 2 * DAY, state: { broken: true } });
      expect(await store.get(KEY, 'redis')).toBeNull();
      await store.put(KEY, { kind: 'redis', slotAt: now + 1, state: { hits: 3 } });
      expect(await store.get(KEY, 'redis')).toEqual({ hits: 3 });
      // a day ahead exactly is still believed: an older slot does not replace it
      await store.put(KEY, { kind: 'redis', slotAt: now + DAY, state: { hits: 2 } });
      await store.put(KEY, { kind: 'redis', slotAt: now + 2, state: { hits: 4 } });
      expect(await store.get(KEY, 'redis')).toEqual({ hits: 2 });
      const reasons = w.logger.lines.map((line) => line.fields['reason']);
      expect(reasons.length).toBeGreaterThan(0);
      expect(new Set(reasons)).toEqual(new Set(['ahead']));
    }
  });

  it('an entry in Redis more than a day ahead of the clock is not served', async () => {
    const { worker, redis, clock, logger } = world();
    redis.plant(NAME, envelope(clock.at + DAY + 1, { hits: 9 }, 'redis'));
    expect(await worker().get(KEY, 'redis')).toBeNull();
    redis.plant(NAME, envelope(clock.at + DAY, { hits: 9 }, 'redis'));
    expect(await worker().get(KEY, 'redis')).toEqual({ hits: 9 });
    expect(logger.lines).toEqual([{ level: 'warn', event: 'runner.state_invalid', fields: { checkId: CHECK, kind: 'redis', reason: 'ahead' } }]);
  });

  it('a slot that is not a safe integer is not written', async () => {
    const { worker, redis, logger } = world();
    for (const slotAt of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) await worker().put(KEY, { kind: 'redis', slotAt, state: { hits: 1 } });
    expect(redis.calls).toEqual([]);
    expect(logger.events()).toEqual(Array<string>(4).fill('runner.state_dropped'));
  });
});

describe('bounded on write', () => {
  const big = (bytes: number): unknown => ({ pad: 'x'.repeat(bytes - '{"pad":""}'.length) });

  it('keeps a state of exactly MAX_STATE_BYTES and drops one byte more, emptying the entry', async () => {
    const { worker, redis, logger } = world();
    const a = worker();
    await a.put(KEY, { kind: 'k8s', slotAt: SLOT, state: big(MAX_STATE_BYTES) });
    expect(await worker().get(KEY, 'k8s')).toEqual(big(MAX_STATE_BYTES));
    expect(logger.events()).toEqual([]);
    await a.put(KEY, { kind: 'k8s', slotAt: SLOT + 1, state: big(MAX_STATE_BYTES + 1) });
    // the next run starts without a baseline, on this worker and on another
    expect(await a.get(KEY, 'k8s')).toBeNull();
    expect(await worker().get(KEY, 'k8s')).toBeNull();
    expect(redis.raw(NAME)).toBe(`${SLOT + 1}|`);
    expect(logger.lines).toEqual([{ level: 'warn', event: 'runner.state_dropped', fields: { checkId: CHECK, kind: 'k8s', reason: 'size' } }]);
  });

  it('empties the process copy too (Redis away)', async () => {
    const store = memoryStateStore({ logger: recordingLogger() });
    await store.put(KEY, { kind: 'k8s', slotAt: SLOT, state: { n: 1 } });
    await store.put(KEY, { kind: 'k8s', slotAt: SLOT + 1, state: big(MAX_STATE_BYTES + 1) });
    expect(await store.get(KEY, 'k8s')).toBeNull();
  });

  it('counts bytes, not characters', async () => {
    const { worker, logger } = world();
    const chars = Math.floor((MAX_STATE_BYTES - '{"pad":""}'.length) / 2) + 1;
    await worker().put(KEY, { kind: 'k8s', slotAt: SLOT, state: { pad: 'ж'.repeat(chars) } });
    expect(logger.events()).toEqual(['runner.state_dropped']);
  });

  it(`keeps a state nested ${MAX_STATE_DEPTH} deep and drops one nested deeper`, async () => {
    const { worker, logger } = world();
    await worker().put(KEY, { kind: 'node', slotAt: SLOT, state: nested(MAX_STATE_DEPTH) });
    expect(await worker().get(KEY, 'node')).toEqual(nested(MAX_STATE_DEPTH));
    await worker().put(KEY, { kind: 'node', slotAt: SLOT + 1, state: nested(MAX_STATE_DEPTH + 1) });
    expect(await worker().get(KEY, 'node')).toBeNull();
    expect(logger.lines).toEqual([{ level: 'warn', event: 'runner.state_dropped', fields: { checkId: CHECK, kind: 'node', reason: 'depth' } }]);
  });

  it('drops a state JSON cannot carry', async () => {
    const { worker, logger } = world();
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    for (const state of [10n, cyclic, (): number => 1, Symbol('s')]) await worker().put(KEY, { kind: 'node', slotAt: SLOT, state });
    expect(logger.lines.map((line) => line.fields['reason'])).toEqual(Array<string>(4).fill('unserialisable'));
    expect(await worker().get(KEY, 'node')).toBeNull();
  });

  it('keeps at most maxEntries in the process, the oldest goes first, evictions logged once per period with a count', async () => {
    const logger = recordingLogger();
    const clock = new Clock();
    const store = memoryStateStore({ logger, now: clock.now, maxEntries: 2, logEveryMs: 60_000 });
    const at = (location: string): StateKey => ({ ...KEY, location });
    await store.put(at('fra'), { kind: 'redis', slotAt: SLOT, state: { n: 1 } });
    await store.put(at('hel'), { kind: 'redis', slotAt: SLOT, state: { n: 2 } });
    // writing fra again makes hel the oldest
    await store.put(at('fra'), { kind: 'redis', slotAt: SLOT + 1, state: { n: 3 } });
    await store.put(at('msk'), { kind: 'redis', slotAt: SLOT, state: { n: 4 } });
    expect(await store.get(at('hel'), 'redis')).toBeNull();
    expect(await store.get(at('fra'), 'redis')).toEqual({ n: 3 });
    expect(await store.get(at('msk'), 'redis')).toEqual({ n: 4 });
    await store.put(at('agent:x'), { kind: 'redis', slotAt: SLOT, state: { n: 5 } });
    await store.put(at('agent:y'), { kind: 'redis', slotAt: SLOT, state: { n: 6 } });
    expect(logger.lines).toEqual([{ level: 'warn', event: 'runner.state_evicted', fields: { count: 1, maxEntries: 2 } }]);
    clock.at += 60_000;
    await store.put(at('agent:z'), { kind: 'redis', slotAt: SLOT, state: { n: 7 } });
    expect(logger.lines.at(-1)).toEqual({ level: 'warn', event: 'runner.state_evicted', fields: { count: 3, maxEntries: 2 } });
  });
});

describe('untrusted on read', () => {
  const garbage: readonly (readonly [string, string, string])[] = [
    ['not ours at all', 'hello', 'format'],
    ['no slot', '|{"v":1}', 'format'],
    ['a slot that is not a number', 'abc|{}', 'format'],
    ['a slot of more than 16 digits', `${'9'.repeat(17)}|{}`, 'format'],
    ['broken JSON', `${SLOT}|{"v":1,`, 'json'],
    ['another version', `${SLOT}|${JSON.stringify({ v: 2, kind: 'redis', slot_at: SLOT, state: { hits: 1 } })}`, 'shape'],
    ['an unknown kind', `${SLOT}|${JSON.stringify({ v: 1, kind: 'ftp', slot_at: SLOT, state: { hits: 1 } })}`, 'shape'],
    ['no state', `${SLOT}|${JSON.stringify({ v: 1, kind: 'redis', slot_at: SLOT })}`, 'shape'],
    ['a null state', `${SLOT}|${JSON.stringify({ v: 1, kind: 'redis', slot_at: SLOT, state: null })}`, 'shape'],
    ['a fractional slot_at', `${SLOT}|${JSON.stringify({ v: 1, kind: 'redis', slot_at: SLOT + 0.5, state: { hits: 1 } })}`, 'shape'],
    ['an array', `${SLOT}|[1,2]`, 'shape'],
    ['a slot that differs from the envelope', envelope(SLOT + 1, { hits: 1 }, 'redis').replace(`${SLOT + 1}|`, `${SLOT}|`), 'slot'],
    ['nesting past the bound', envelope(SLOT, nested(MAX_STATE_DEPTH + 1), 'redis'), 'depth'],
    ['nesting that would overflow a recursive walk', `${SLOT}|${'['.repeat(20_000)}${']'.repeat(20_000)}`, 'depth'],
    ['a value past MAX_VALUE_BYTES', envelope(SLOT, { pad: 'x'.repeat(MAX_VALUE_BYTES) }, 'redis'), 'size'],
  ];

  it.each(garbage)('drops and logs %s, without throwing', async (_name, value, reason) => {
    const { worker, redis, logger } = world();
    redis.plant(NAME, value);
    expect(await worker().get(KEY, 'redis')).toBeNull();
    expect(logger.lines).toEqual([{ level: 'warn', event: 'runner.state_invalid', fields: { checkId: CHECK, kind: 'redis', reason } }]);
  });

  it('reads at most MAX_VALUE_BYTES + 1 bytes of an entry', async () => {
    const { worker, redis } = world();
    await worker().get(KEY, 'redis');
    expect(redis.calls).toEqual([`getrange ${NAME} 0 ${MAX_VALUE_BYTES}`]);
  });

  it('a value of exactly MAX_VALUE_BYTES is read', () => {
    const head = `${SLOT}|{"v":1,"kind":"redis","slot_at":${SLOT},"state":{"pad":""}}`;
    const value = head.replace('"pad":""', `"pad":"${'x'.repeat(MAX_VALUE_BYTES - head.length)}"`);
    expect(Buffer.byteLength(value)).toBe(MAX_VALUE_BYTES);
    expect(decodeValue(value)).toMatchObject({ ok: true, entry: { kind: 'redis', slotAt: SLOT } });
    expect(decodeValue(`${value} `)).toEqual({ ok: false, reason: 'size' });
  });

  it('an emptied entry and a missing one are no state, without a log', () => {
    expect(decodeValue('')).toEqual({ ok: true, entry: null });
    expect(decodeValue(`${SLOT}|`)).toEqual({ ok: true, entry: { kind: null, slotAt: SLOT, state: null } });
  });

  it('a malformed entry in Redis leaves the process copy to the run', async () => {
    const { worker, redis } = world();
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    redis.plant(NAME, 'garbage');
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
  });

  it('logs no part of the state', async () => {
    const { worker, redis, logger } = world();
    redis.plant(NAME, `${SLOT}|{"v":1,"kind":"redis","slot_at":${SLOT},"state":"queue-secret-name"`);
    await worker().get(KEY, 'redis');
    await worker().put(KEY, { kind: 'redis', slotAt: SLOT, state: { name: 'queue-secret-name', pad: 'x'.repeat(MAX_STATE_BYTES) } });
    expect(logger.lines).toHaveLength(2);
    expect(JSON.stringify(logger.lines)).not.toContain('queue-secret-name');
  });

  it('withinDepth walks a deep value without recursion', () => {
    expect(withinDepth(nested(100_000), 200_000)).toBe(true);
    expect(withinDepth(nested(3), 3)).toBe(true);
    expect(withinDepth(nested(4), 3)).toBe(false);
    expect(withinDepth({ a: { b: [{}] } }, 3)).toBe(false);
    expect(withinDepth('text', 0)).toBe(true);
  });
});

describe('a key that is not a run key', () => {
  it.each([
    ['an org that is not a uuid', { ...KEY, orgId: '*' }],
    ['a check with a separator', { ...KEY, checkId: `${CHECK}/x` }],
    ['an uppercase uuid', { ...KEY, envId: OTHER_ORG.toUpperCase() }],
    ['a location with a slash', { ...KEY, location: 'fra/../x' }],
    ['an empty location', { ...KEY, location: '' }],
  ])('%s touches neither Redis nor the process copy', async (_name, key) => {
    const { worker, redis, logger } = world();
    const a = worker();
    await a.put(key, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await a.get(key, 'redis')).toBeNull();
    expect(redis.calls).toEqual([]);
    expect(logger.events()).toEqual(['runner.state_key_invalid', 'runner.state_key_invalid']);
  });
});

describe('Redis unavailable', () => {
  it('a run neither fails nor loses the state of this process; logged once per period; Redis left alone for retryAfterMs', async () => {
    const { worker, redis, logger, clock } = world();
    const a = worker({ retryAfterMs: 5_000, logEveryMs: 60_000 });
    await a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT, state: rabbit(1, 1) });
    redis.mode = 'error';
    clock.at += 30_000;
    await expect(a.get(KEY, 'rabbitmq')).resolves.toEqual(rabbit(1, 1));
    await expect(a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT + 30_000, state: rabbit(1, 2) })).resolves.toBeUndefined();
    // within the pause Redis is not asked: the newer state is this process's
    expect(redis.calls).toEqual([`eval ${NAME}`, `getrange ${NAME} 0 ${MAX_VALUE_BYTES}`]);
    expect(await a.get(KEY, 'rabbitmq')).toEqual(rabbit(1, 2));
    // after the pause it is asked again, fails again, and is not logged again within the period
    clock.at += 5_000;
    expect(await a.get(KEY, 'rabbitmq')).toEqual(rabbit(1, 2));
    expect(redis.calls).toHaveLength(3);
    expect(logger.lines).toEqual([
      { level: 'warn', event: 'runner.state_store_unavailable', fields: { op: 'read', reason: 'Error', retryAfterMs: 5_000 } },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain('10.0.0.9');
    clock.at += 60_000;
    await a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT + 90_000, state: rabbit(1, 3) });
    expect(logger.events()).toEqual(['runner.state_store_unavailable', 'runner.state_store_unavailable']);
    // back: logged once, and the newer state of this process wins over the older entry in Redis
    redis.mode = 'ok';
    clock.at += 5_000;
    expect(await a.get(KEY, 'rabbitmq')).toEqual(rabbit(1, 3));
    expect(await a.get(KEY, 'rabbitmq')).toEqual(rabbit(1, 3));
    expect(logger.events()).toEqual(['runner.state_store_unavailable', 'runner.state_store_unavailable', 'runner.state_store_recovered']);
    await a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT + 120_000, state: rabbit(1, 4) });
    expect(await worker().get(KEY, 'rabbitmq')).toEqual(rabbit(1, 4));
  });

  it('a Redis that does not answer costs one timeout, and a late error is not unhandled', async () => {
    for (const mode of ['hang', 'late-error'] as const) {
      const { worker, redis, logger } = world();
      const a = worker({ timeoutMs: 10 });
      redis.mode = mode;
      const started = Date.now();
      await expect(a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } })).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
      expect(logger.lines).toEqual([
        { level: 'warn', event: 'runner.state_store_unavailable', fields: { op: 'write', reason: 'StoreTimeout', retryAfterMs: 5_000 } },
      ]);
    }
    // the late rejections fire after the timeouts; vitest fails the run on an unhandled one
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('an error answer of Redis (WRONGTYPE) is a fault of the entry: logged, no pause for the other checks', async () => {
    const { worker, redis, logger } = world();
    const a = worker();
    redis.mode = 'reply';
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
    expect(logger.lines).toEqual([
      { level: 'warn', event: 'runner.state_invalid', fields: { checkId: CHECK, kind: 'redis', reason: 'reply', op: 'write' } },
      { level: 'warn', event: 'runner.state_invalid', fields: { checkId: CHECK, kind: 'redis', reason: 'reply', op: 'read' } },
    ]);
    // Redis is asked again at once, for this check and for another
    redis.mode = 'ok';
    const other = { ...KEY, location: 'hel' };
    await a.put(other, { kind: 'redis', slotAt: SLOT, state: { hits: 2 } });
    expect(await worker().get(other, 'redis')).toEqual({ hits: 2 });
    expect(redis.calls).toHaveLength(4);
    expect(logger.events()).not.toContain('runner.state_store_unavailable');
  });

  it('a client that throws instead of rejecting is handled the same', async () => {
    const { worker, redis, logger } = world();
    redis.mode = 'throw';
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
    expect(logger.events()).toEqual(['runner.state_store_unavailable']);
  });

  it('a miss in Redis (restarted without persistence) leaves the process copy to the run', async () => {
    const { worker, redis } = world();
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    redis.values.clear();
    expect(await a.get(KEY, 'redis')).toEqual({ hits: 1 });
  });

  it('an emptied entry of a newer slot in Redis wins over the older process copy', async () => {
    const { worker, redis } = world();
    const a = worker();
    await a.put(KEY, { kind: 'redis', slotAt: SLOT, state: { hits: 1 } });
    redis.plant(NAME, `${SLOT + 1}|`);
    expect(await a.get(KEY, 'redis')).toBeNull();
  });
});

describe('closeStateRedis', () => {
  const client = (quit: () => Promise<unknown>) => {
    const seen: string[] = [];
    return {
      seen,
      quit: () => {
        seen.push('quit');
        return quit();
      },
      disconnect: () => {
        seen.push('disconnect');
      },
    };
  };

  it('a QUIT that never settles: the socket is closed after the timeout', async () => {
    const redis = client(() => new Promise(() => undefined));
    const started = Date.now();
    await closeStateRedis(redis, 20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(redis.seen).toEqual(['quit', 'disconnect']);
  });

  it('a QUIT that is answered closes nothing more', async () => {
    const redis = client(() => Promise.resolve('OK'));
    await closeStateRedis(redis, 1_000);
    expect(redis.seen).toEqual(['quit']);
  });

  it('a QUIT that fails or throws: the socket is closed, nothing is thrown', async () => {
    const failing = client(() => Promise.reject(new Error('Connection is closed.')));
    await expect(closeStateRedis(failing)).resolves.toBeUndefined();
    expect(failing.seen).toEqual(['quit', 'disconnect']);
    const throwing = client(() => {
      throw new Error('closed');
    });
    await expect(closeStateRedis(throwing)).resolves.toBeUndefined();
    expect(throwing.seen).toEqual(['quit', 'disconnect']);
  });

  it('waits about a second by default', () => {
    expect(QUIT_TIMEOUT_MS).toBe(1_000);
  });
});

describe('options', () => {
  it('checkStatePrefix refuses what the store refuses', () => {
    expect(() => checkStatePrefix('dozor:')).not.toThrow();
    expect(() => checkStatePrefix('')).not.toThrow();
    expect(() => checkStatePrefix('a b')).toThrow(RangeError);
    expect(() => checkStatePrefix('x'.repeat(65))).toThrow(RangeError);
  });

  it.each([
    ['ttlMs', { ttlMs: 0 }],
    ['ttlMs', { ttlMs: Number.NaN }],
    ['ttlMs', { ttlMs: 8 * 24 * 60 * 60_000 }],
    ['timeoutMs', { timeoutMs: -1 }],
    ['timeoutMs', { timeoutMs: 1.5 }],
    ['retryAfterMs', { retryAfterMs: Number.POSITIVE_INFINITY }],
    ['logEveryMs', { logEveryMs: 0 }],
    ['maxEntries', { maxEntries: 0 }],
    ['prefix', { prefix: 'a b' }],
    ['prefix', { prefix: 'x'.repeat(65) }],
  ])('refuses an invalid %s', (name, options) => {
    expect(() => memoryStateStore({ logger: recordingLogger(), ...options })).toThrow(name);
  });
});
