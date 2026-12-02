import { describe, expect, it } from 'vitest';
import { Backoff } from '../connection/backoff.ts';
import { ResultBuffer } from '../results/buffer.ts';
import { maxSampleAgeMs, maxStateGapMs } from '../checks/derived.ts';
import { LimiterAborted, MemoryLimiter, RUN_MEMORY } from './limiter.ts';
import { SecretStore, secretRefs } from './secrets.ts';
import { StateStore } from './state.ts';

describe('backoff', () => {
  it('grows exponentially with jitter up to the maximum', () => {
    const low = new Backoff({ baseMs: 1000, maxMs: 60_000, stableMs: 60_000 }, () => 0);
    const high = new Backoff({ baseMs: 1000, maxMs: 60_000, stableMs: 60_000 }, () => 1);
    const lows = Array.from({ length: 9 }, () => low.next());
    const highs = Array.from({ length: 9 }, () => high.next());
    expect(lows).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
    expect(highs).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  it('resets only after a stable connection', () => {
    const backoff = new Backoff({ baseMs: 100, maxMs: 10_000, stableMs: 5000 }, () => 1);
    backoff.next();
    backoff.next();
    backoff.next();
    backoff.connectionEnded(4999);
    expect(backoff.next()).toBe(800);
    backoff.connectionEnded(5000);
    expect(backoff.next()).toBe(100);
  });

  it('waits the longest step after the token was refused', () => {
    const backoff = new Backoff({ baseMs: 100, maxMs: 10_000, stableMs: 5000 }, () => 1);
    backoff.refused();
    expect(backoff.next()).toBe(10_000);
  });
});

describe('result buffer', () => {
  it('drops the oldest when full by count and reports it', () => {
    const buffer = new ResultBuffer({ maxCount: 3, maxBytes: 1000 });
    for (const text of ['a', 'b', 'c']) expect(buffer.push(text).dropped).toBe(0);
    expect(buffer.push('d')).toEqual({ accepted: true, dropped: 1 });
    expect(buffer.take(10, 1000).map((b) => b.text)).toEqual(['b', 'c', 'd']);
    expect(buffer.droppedTotal).toBe(1);
  });

  it('drops the oldest when full by bytes', () => {
    const buffer = new ResultBuffer({ maxCount: 100, maxBytes: 10 });
    buffer.push('aaaa');
    buffer.push('bbbb');
    expect(buffer.push('cccc').dropped).toBe(1);
    expect(buffer.sizeBytes).toBe(8);
    expect(buffer.push('x'.repeat(11))).toEqual({ accepted: false, dropped: 1 });
  });

  it('removes results only when they are acknowledged, and sends unacknowledged ones again in order', () => {
    const buffer = new ResultBuffer({ maxCount: 100, maxBytes: 1000 });
    buffer.push('1');
    buffer.push('2');
    buffer.push('3');
    const first = buffer.take(2, 1000);
    expect(first.map((b) => b.text)).toEqual(['1', '2']);
    expect(buffer.take(10, 1000).map((b) => b.text)).toEqual(['3']);
    expect(buffer.size).toBe(3);
    buffer.ack([first[0]?.seq ?? 0]);
    expect(buffer.size).toBe(2);
    buffer.requeue();
    expect(buffer.take(10, 1000).map((b) => b.text)).toEqual(['2', '3']);
  });

  it('takes batches bounded by bytes, at least one', () => {
    const buffer = new ResultBuffer({ maxCount: 100, maxBytes: 1000 });
    buffer.push('x'.repeat(50));
    buffer.push('y'.repeat(50));
    expect(buffer.take(10, 10)).toHaveLength(1);
  });
});

describe('secrets', () => {
  it('finds references at any depth', () => {
    expect([...secretRefs({ password: { secret: 'db' }, headers: [{ k: 'A', secret: 'api' }], ca: { secret: 'ca' } })].sort()).toEqual(['api', 'ca', 'db']);
  });

  it('prefers the secret of the environment, falls back to the company, and forgets what is not needed', () => {
    const store = new SecretStore();
    store.set({ name: 'db', envId: null }, 'org-value');
    store.set({ name: 'db', envId: 'prod' }, 'prod-value');
    store.set({ name: 'old', envId: null }, 'old-value');
    expect(store.get('db', 'prod')).toBe('prod-value');
    expect(store.get('db', 'dev')).toBe('org-value');
    expect(store.retain([{ name: 'db', envId: null }])).toBe(2);
    expect(store.get('db', 'prod')).toBe('org-value');
    expect(store.get('old', 'prod')).toBeUndefined();
    expect([...store.texts()]).toEqual(['org-value']);
    store.clear();
    expect(store.size).toBe(0);
  });

  it('never shows a value through JSON or inspection of the store', () => {
    const store = new SecretStore();
    store.set({ name: 'db', envId: null }, 'very-secret-value');
    expect(JSON.stringify(store)).not.toContain('very-secret-value');
  });
});

describe('state between runs', () => {
  it('is kept per check and environment and dropped with the check', () => {
    const states = new StateStore({ maxBytes: 1000, maxTotalBytes: 10_000 });
    expect(states.put('c1', 'e1', { hits: 1 })).toBe('kept');
    states.put('c1', 'e2', { hits: 2 });
    states.put('c2', 'e1', { hits: 3 });
    expect(states.put('c1', 'e1', null)).toBe('unchanged');
    expect(states.get('c1', 'e1')).toEqual({ hits: 1 });
    states.dropCheck('c1');
    expect(states.get('c1', 'e1')).toBeNull();
    expect(states.get('c1', 'e2')).toBeNull();
    expect(states.get('c2', 'e1')).toEqual({ hits: 3 });
  });

  it('is bounded per state and in total (the oldest goes)', () => {
    const states = new StateStore({ maxBytes: 50, maxTotalBytes: 100 });
    states.put('a', 'e', { v: 'x'.repeat(10) });
    expect(states.put('a', 'e', { v: 'x'.repeat(100) })).toBe('too_large');
    expect(states.get('a', 'e')).toBeNull();
    states.put('a', 'e', { v: 'x'.repeat(30) });
    states.put('b', 'e', { v: 'x'.repeat(30) });
    states.put('c', 'e', { v: 'x'.repeat(30) });
    expect(states.get('a', 'e')).toBeNull();
    expect(states.bytes).toBeLessThanOrEqual(100);
  });
});

describe('maxStateGapMs and maxSampleAgeMs', () => {
  it('are several intervals plus the timeout, capped at a day', () => {
    expect(maxStateGapMs(30, 5000)).toBe(95_000);
    expect(maxStateGapMs(600, 10_000)).toBe(1_810_000);
    expect(maxStateGapMs(86_400, 1000)).toBe(86_400_000);
    expect(maxSampleAgeMs(60, 5000)).toBe(185_000);
  });

  it('always exceed the time between two runs of the check (no_consumers can fire)', () => {
    for (const interval of [1, 30, 60, 300, 3600]) {
      const timeout = 5000;
      expect(maxStateGapMs(interval, timeout)).toBeGreaterThan(interval * 1000 + timeout);
    }
  });
});

describe('memory limiter', () => {
  it('reserves the memory of a kind and lets the next run in when it is given back', async () => {
    const limiter = new MemoryLimiter(RUN_MEMORY.kafka * 2, 64);
    const a = await limiter.acquire(RUN_MEMORY.kafka);
    const b = await limiter.acquire(RUN_MEMORY.kafka);
    let third = false;
    const c = limiter.acquire(RUN_MEMORY.kafka).then((release) => {
      third = true;
      return release;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(third).toBe(false);
    expect(limiter.waiting).toBe(1);
    a();
    a();
    (await c)();
    b();
    expect(limiter.inUse).toBe(0);
    expect(limiter.running).toBe(0);
  });

  it('keeps the order: a heavy run is not overtaken by light ones', async () => {
    const limiter = new MemoryLimiter(100, 64);
    const first = await limiter.acquire(60);
    const order: string[] = [];
    const heavy = limiter.acquire(80).then((r) => (order.push('heavy'), r));
    const light = limiter.acquire(10).then((r) => (order.push('light'), r));
    first();
    (await heavy)();
    (await light)();
    expect(order).toEqual(['heavy', 'light']);
  });

  it('bounds the number of runs and gives up waiting on abort', async () => {
    const limiter = new MemoryLimiter(1000, 1);
    const one = await limiter.acquire(1);
    const controller = new AbortController();
    const waiting = limiter.acquire(1, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(LimiterAborted);
    one();
    const again = await limiter.acquire(1);
    again();
  });

  it('runs a kind heavier than the whole budget alone', async () => {
    const limiter = new MemoryLimiter(10, 64);
    const release = await limiter.acquire(RUN_MEMORY.kafka);
    expect(limiter.inUse).toBe(10);
    release();
  });

  it('sizes Kafka by its 32 MiB of answers and more on the heap', () => {
    expect(RUN_MEMORY.kafka).toBeGreaterThan(32 * 1024 * 1024);
    expect(RUN_MEMORY.k8s).toBeGreaterThan(48 * 1024 * 1024);
  });
});
