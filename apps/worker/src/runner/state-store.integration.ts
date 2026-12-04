// The checker state store against the Redis of the dev stand: the Lua write (order by slot, the guard against a slot too far ahead,
// the TTL), the bounded read, two workers with their own clients, and a Redis that is away. Keys live under a prefix of the run and
// are deleted at the end.
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDIS_URL, redisPrefix } from '../integration/support.ts';
import type { Logger } from '../logger.ts';
import {
  type CheckerStateStore,
  MAX_SLOT_AHEAD_MS,
  MAX_STATE_BYTES,
  MAX_VALUE_BYTES,
  redisStateStore,
  type StateKey,
  type StateStoreOptions,
  STATE_TTL_MS,
} from './state-store.ts';

const ORG = '00000000-0000-7000-8000-0000000001a1';
const CHECK = '00000000-0000-7000-8000-0000000001a2';
const ENV = '00000000-0000-7000-8000-0000000001a3';
const KEY: StateKey = { orgId: ORG, checkId: CHECK, envId: ENV, location: 'fra' };
const SLOT = Date.now();
const prefix = redisPrefix();
const NAME = `${prefix}state:${ORG}/${CHECK}/${ENV}/fra`;

const events: string[] = [];
const logger: Logger = { info: (event) => events.push(event), warn: (event) => events.push(event), error: (event) => events.push(event) };

// the options of the client checkRunner() makes for the states: no offline queue, one retry
const client = (url = REDIS_URL): Redis => new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false });

let raw: Redis;
let clientA: Redis;
let clientB: Redis;
let a: CheckerStateStore;
let b: CheckerStateStore;
const store = (redis: Redis, options: Partial<StateStoreOptions> = {}): CheckerStateStore => redisStateStore(redis, { logger, prefix, ...options });
const ready = (redis: Redis): Promise<unknown> => (redis.status === 'ready' ? Promise.resolve() : new Promise((resolve) => redis.once('ready', resolve)));

beforeAll(async () => {
  raw = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  clientA = client();
  clientB = client();
  await Promise.all([ready(clientA), ready(clientB)]);
  a = store(clientA);
  b = store(clientB);
});

afterAll(async () => {
  const keys = await raw.keys(`${prefix}*`);
  if (keys.length > 0) await raw.del(...keys);
  raw.disconnect();
  clientA.disconnect();
  clientB.disconnect();
});

describe('the state store on Redis', () => {
  it('two workers with their own clients hand the state over, under the run key, with the TTL', async () => {
    await a.put(KEY, { kind: 'rabbitmq', slotAt: SLOT, state: { target: 't', queues: [{ queue: 'q', since_ms: 1, seen_ms: 1 }] } });
    expect(await raw.get(NAME)).toBe(`${SLOT}|{"v":1,"kind":"rabbitmq","slot_at":${SLOT},"state":{"target":"t","queues":[{"queue":"q","since_ms":1,"seen_ms":1}]}}`);
    const ttl = await raw.pttl(NAME);
    expect(ttl).toBeGreaterThan(STATE_TTL_MS - 60_000);
    expect(ttl).toBeLessThanOrEqual(STATE_TTL_MS);
    expect(await b.get(KEY, 'rabbitmq')).toEqual({ target: 't', queues: [{ queue: 'q', since_ms: 1, seen_ms: 1 }] });
    await b.put(KEY, { kind: 'rabbitmq', slotAt: SLOT + 30_000, state: { target: 't', queues: [{ queue: 'q', since_ms: 1, seen_ms: 30_001 }] } });
    expect(await a.get(KEY, 'rabbitmq')).toEqual({ target: 't', queues: [{ queue: 'q', since_ms: 1, seen_ms: 30_001 }] });
    expect(await a.get({ ...KEY, orgId: '00000000-0000-7000-8000-0000000001b1' }, 'rabbitmq')).toBeNull();
  });

  it('the Lua write keeps the newer slot, replaces on the same slot, and does not believe a slot too far ahead', async () => {
    const key = { ...KEY, location: 'agent:lua' };
    const name = `${prefix}state:${ORG}/${CHECK}/${ENV}/agent:lua`;
    const value = async (): Promise<unknown> => store(raw).get(key, 'redis');
    await a.put(key, { kind: 'redis', slotAt: SLOT + 100, state: { n: 1 } });
    await b.put(key, { kind: 'redis', slotAt: SLOT + 99, state: { n: 0 } });
    expect(await value()).toEqual({ n: 1 });
    await b.put(key, { kind: 'redis', slotAt: SLOT + 100, state: { n: 2 } });
    expect(await value()).toEqual({ n: 2 });
    await raw.set(name, `${SLOT + 100 + MAX_SLOT_AHEAD_MS}|`);
    await a.put(key, { kind: 'redis', slotAt: SLOT + 100, state: { n: 3 } });
    expect(await raw.get(name)).toBe(`${SLOT + 100 + MAX_SLOT_AHEAD_MS}|`);
    await raw.set(name, `${SLOT + 101 + MAX_SLOT_AHEAD_MS}|`);
    await a.put(key, { kind: 'redis', slotAt: SLOT + 100, state: { n: 4 } });
    expect(await value()).toEqual({ n: 4 });
    await raw.set(name, 'not a state');
    await a.put(key, { kind: 'redis', slotAt: 1, state: { n: 5 } });
    expect(await value()).toEqual({ n: 5 });
  });

  it('an entry expires with its TTL', async () => {
    const key = { ...KEY, location: 'hel' };
    await store(clientA, { ttlMs: 300 }).put(key, { kind: 'redis', slotAt: SLOT, state: { n: 1 } });
    expect(await store(clientB).get(key, 'redis')).toEqual({ n: 1 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await store(clientB).get(key, 'redis')).toBeNull();
  });

  it('a state past the bound empties the entry for every worker', async () => {
    const key = { ...KEY, location: 'msk' };
    await a.put(key, { kind: 'k8s', slotAt: SLOT, state: { n: 1 } });
    await a.put(key, { kind: 'k8s', slotAt: SLOT + 1, state: { pad: 'x'.repeat(MAX_STATE_BYTES) } });
    expect(await raw.get(`${prefix}state:${ORG}/${CHECK}/${ENV}/msk`)).toBe(`${SLOT + 1}|`);
    expect(await store(clientB).get(key, 'k8s')).toBeNull();
  });

  it('reads at most MAX_VALUE_BYTES + 1 bytes of a large value and drops it', async () => {
    const key = { ...KEY, location: 'agent:big' };
    const name = `${prefix}state:${ORG}/${CHECK}/${ENV}/agent:big`;
    await raw.set(name, `${SLOT}|${'y'.repeat(1_000_000)}`);
    expect(await raw.getrange(name, 0, MAX_VALUE_BYTES)).toHaveLength(MAX_VALUE_BYTES + 1);
    events.length = 0;
    expect(await store(clientB).get(key, 'redis')).toBeNull();
    expect(events).toEqual(['runner.state_invalid']);
  });

  it('a key of another type is an error answer (ReplyError): logged for that entry, no pause, the copy of the process serves', async () => {
    const key = { ...KEY, location: 'agent:hash' };
    await raw.hset(`${prefix}state:${ORG}/${CHECK}/${ENV}/agent:hash`, 'f', 'v');
    const own = store(clientA);
    events.length = 0;
    await expect(own.put(key, { kind: 'redis', slotAt: SLOT, state: { n: 1 } })).resolves.toBeUndefined();
    expect(await own.get(key, 'redis')).toEqual({ n: 1 });
    expect(events).toEqual(['runner.state_invalid', 'runner.state_invalid']);
    // no pause: the next check is written to Redis at once
    await own.put({ ...KEY, location: 'agent:next' }, { kind: 'redis', slotAt: SLOT, state: { n: 2 } });
    expect(await store(clientB).get({ ...KEY, location: 'agent:next' }, 'redis')).toEqual({ n: 2 });
    expect(events).toEqual(['runner.state_invalid', 'runner.state_invalid']);
  });

  it('a Redis that is away costs no run: the calls end at once and the copy of the process serves', async () => {
    const away = client('redis://:dev-only-redis@127.0.0.1:1');
    away.on('error', () => undefined);
    try {
      const own = store(away, { timeoutMs: 2_000 });
      events.length = 0;
      const started = Date.now();
      await own.put(KEY, { kind: 'redis', slotAt: SLOT, state: { n: 1 } });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await own.get(KEY, 'redis')).toEqual({ n: 1 });
      expect(events).toEqual(['runner.state_store_unavailable']);
    } finally {
      away.disconnect();
    }
  });
});
