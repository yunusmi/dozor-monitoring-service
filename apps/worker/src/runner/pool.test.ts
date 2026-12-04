// Isolation of check runs: a run that crashes, hangs or eats its memory ends its own thread, never the process or another run.
import { afterEach, describe, expect, it } from 'vitest';
import { type PoolOutcome, PoolClosedError, ThreadPool, type ThreadPoolOptions } from './pool.ts';
import type { Behaviour } from './testing/behaviours.ts';

const ENTRY = new URL('./testing/behaviours.ts', import.meta.url);
const EXEC_ARGV = ['--disable-warning=ExperimentalWarning', '--experimental-strip-types'];

let pools: ThreadPool[] = [];

function pool(options: Partial<ThreadPoolOptions> = {}): ThreadPool {
  const created = new ThreadPool({
    entry: ENTRY,
    execArgv: EXEC_ARGV,
    size: 4,
    resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    ...options,
  });
  pools.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(pools.map((p) => p.close()));
  pools = [];
});

const never = new AbortController().signal;
const run = (p: ThreadPool, behaviour: Behaviour, limitMs = 5_000, signal = never): Promise<PoolOutcome> => p.run(behaviour, limitMs, signal);

describe('ThreadPool', () => {
  it('runs a task in a thread and answers its value', async () => {
    const p = pool();
    await expect(run(p, { kind: 'echo', value: { a: [1, 2] } })).resolves.toEqual({ kind: 'done', value: { a: [1, 2] } });
  });

  it('gives a thread an empty environment', async () => {
    process.env['DOZOR_POOL_TEST_SECRET'] = 'must-not-be-seen';
    try {
      await expect(run(pool(), { kind: 'env' })).resolves.toEqual({ kind: 'done', value: 0 });
    } finally {
      delete process.env['DOZOR_POOL_TEST_SECRET'];
    }
  });

  it('a handler that throws is a failed run, the thread is not used again', async () => {
    const p = pool({ size: 1 });
    await expect(run(p, { kind: 'throw' })).resolves.toEqual({ kind: 'failed' });
    await expect(run(p, { kind: 'echo', value: 1 })).resolves.toEqual({ kind: 'done', value: 1 });
  });

  it('a crashing check (uncaught throw, process.exit) ends only its thread', async () => {
    const p = pool();
    await expect(run(p, { kind: 'uncaught' })).resolves.toEqual({ kind: 'crashed', reason: 'error' });
    await expect(run(p, { kind: 'exit' })).resolves.toEqual({ kind: 'crashed', reason: 'exit' });
    await expect(run(p, { kind: 'echo', value: 'alive' })).resolves.toEqual({ kind: 'done', value: 'alive' });
  });

  it('a hanging check is killed at its time limit', async () => {
    const p = pool();
    const started = performance.now();
    await expect(run(p, { kind: 'hang' }, 300)).resolves.toEqual({ kind: 'killed' });
    const took = performance.now() - started;
    // the limit counts from the moment the thread is ready; loading the thread comes on top
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(10_000);
    await expect(run(p, { kind: 'echo', value: 2 })).resolves.toEqual({ kind: 'done', value: 2 });
  });

  it('a memory hog is stopped by the heap limit of its thread', async () => {
    const p = pool();
    const before = process.memoryUsage().heapUsed;
    await expect(run(p, { kind: 'hog' }, 30_000)).resolves.toEqual({ kind: 'crashed', reason: 'memory' });
    // the heap of this process did not take the hog's memory
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024);
    await expect(run(p, { kind: 'echo', value: 3 })).resolves.toEqual({ kind: 'done', value: 3 });
  });

  it('runs at the same time as a crash, a hang and a hog finish with their own values', async () => {
    const p = pool({ size: 6 });
    const outcomes = await Promise.all([
      run(p, { kind: 'uncaught' }),
      run(p, { kind: 'hang' }, 500),
      run(p, { kind: 'hog' }, 30_000),
      run(p, { kind: 'echo', value: 'a', delayMs: 200 }),
      run(p, { kind: 'echo', value: 'b', delayMs: 400 }),
      run(p, { kind: 'exit' }),
    ]);
    expect(outcomes).toEqual([
      { kind: 'crashed', reason: 'error' },
      { kind: 'killed' },
      { kind: 'crashed', reason: 'memory' },
      { kind: 'done', value: 'a' },
      { kind: 'done', value: 'b' },
      { kind: 'crashed', reason: 'exit' },
    ]);
  });

  it('more runs than threads wait for a free thread', async () => {
    const p = pool({ size: 2 });
    const values = await Promise.all(Array.from({ length: 6 }, (_, i) => run(p, { kind: 'echo', value: i, delayMs: 50 })));
    expect(values).toEqual(Array.from({ length: 6 }, (_, i) => ({ kind: 'done', value: i })));
    expect(p.threads).toBeLessThanOrEqual(2);
  });

  it('a thread serves several runs, then it is replaced', async () => {
    const p = pool({ size: 1, maxRunsPerThread: 2 });
    for (let i = 0; i < 5; i += 1) await expect(run(p, { kind: 'echo', value: i })).resolves.toEqual({ kind: 'done', value: i });
  });

  it('an abort ends the run and its thread and throws the reason', async () => {
    const p = pool({ size: 1 });
    const abort = new AbortController();
    const pending = run(p, { kind: 'hang' }, 60_000, abort.signal);
    setTimeout(() => abort.abort(new Error('shutdown')), 300);
    await expect(pending).rejects.toThrow('shutdown');
    await expect(run(p, { kind: 'echo', value: 4 })).resolves.toEqual({ kind: 'done', value: 4 });
  });

  it('a waiting run that is aborted leaves the queue', async () => {
    const p = pool({ size: 1 });
    const busy = run(p, { kind: 'echo', value: 'first', delayMs: 300 });
    const abort = new AbortController();
    const waiting = run(p, { kind: 'echo', value: 'never' }, 5_000, abort.signal);
    abort.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
    await expect(busy).resolves.toEqual({ kind: 'done', value: 'first' });
  });

  it('a thread that never becomes ready is a crash at the start', async () => {
    const p = pool({ entry: new URL('./testing/never-ready.ts', import.meta.url), startTimeoutMs: 300 });
    await expect(run(p, { kind: 'echo', value: 1 })).resolves.toEqual({ kind: 'crashed', reason: 'start' });
  });

  it('close rejects runs in progress and refuses new ones', async () => {
    const p = pool();
    const pending = run(p, { kind: 'hang' }, 60_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await p.close();
    await expect(pending).rejects.toBeInstanceOf(PoolClosedError);
    await expect(run(p, { kind: 'echo', value: 1 })).rejects.toBeInstanceOf(PoolClosedError);
    expect(p.threads).toBe(0);
  });
});
