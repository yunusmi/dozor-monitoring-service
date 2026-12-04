import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../logger.ts';
import type { WriteOutcome } from '../results/writer.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { memoryClaims } from './claims.ts';
import { type ConsumerOptions, type Delivery, RunConsumer } from './consumer.ts';
import { encodeJob, type RunJob } from './job.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const NOW = 1_000_000;

const job: RunJob = {
  v: 1,
  key: runKey(ORG, CHECK, ENV, 'fra', NOW),
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'fra',
  kind: 'http',
  slotAt: NOW,
  expiresAt: NOW + 30_000,
  timeoutMs: 5_000,
};
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const delivery = (change: Partial<Delivery> = {}): Delivery => ({ body: encodeJob(job), location: 'fra', attempt: 0, ...change });

/** A writer that keeps results in memory, keyed like the real one. */
function memoryWriter() {
  const written = new Map<string, RunResult>();
  return {
    written,
    exists: vi.fn((j: RunJob) => Promise.resolve(written.has(j.key))),
    write: vi.fn((j: RunJob, result: RunResult): Promise<WriteOutcome> => {
      if (written.has(j.key)) return Promise.resolve('duplicate');
      written.set(j.key, result);
      return Promise.resolve('written');
    }),
  };
}

function consumer(change: Partial<ConsumerOptions> = {}) {
  const writer = memoryWriter();
  const run = vi.fn((_job: RunJob, _signal: AbortSignal): Promise<RunResult> => Promise.resolve(ok)); // eslint-disable-line @typescript-eslint/no-unused-vars
  const claims = memoryClaims(() => NOW);
  const instance = new RunConsumer({
    broker: { onConnect: () => undefined, publish: () => Promise.resolve() },
    locations: ['fra'],
    runner: inProcessRunner(run),
    writer,
    claims,
    logger: silentLogger,
    now: () => NOW,
    random: () => 0,
    ...change,
  });
  return { instance, writer, run, claims };
}

describe('RunConsumer.decide', () => {
  it('runs a job once and writes its result with the location', async () => {
    const { instance, writer, run } = consumer();
    expect(await instance.decide(delivery())).toEqual({ kind: 'ack', reason: 'done' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(writer.write).toHaveBeenCalledWith(job, ok, new Date(NOW));
  });

  it('acknowledges a redelivered job whose result exists without running it again', async () => {
    const { instance, writer, run } = consumer();
    await instance.decide(delivery());
    expect(await instance.decide(delivery())).toEqual({ kind: 'ack', reason: 'duplicate' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(writer.written.size).toBe(1);
  });

  it('runs two copies delivered at the same time only once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = vi.fn(async () => {
      await gate;
      return ok;
    });
    const { instance, writer } = consumer({ runner: inProcessRunner(run) });
    const first = instance.decide(delivery());
    const second = instance.decide(delivery());
    const deferred = await second;
    release();
    expect(await first).toEqual({ kind: 'ack', reason: 'done' });
    expect(deferred).toMatchObject({ kind: 'defer', reason: 'claimed', attempt: 0 });
    // The copy waits as long as the claim lasts (timeout + margin), at least a second.
    expect(deferred.kind === 'defer' && deferred.delayMs).toBeGreaterThanOrEqual(5_000);
    expect(run).toHaveBeenCalledTimes(1);
    // When the deferred copy comes back, the result is there.
    expect(await instance.decide(delivery())).toEqual({ kind: 'ack', reason: 'duplicate' });
    expect(writer.written.size).toBe(1);
  });

  it('dead-letters a body that is not a job, or a job of another location', async () => {
    const { instance, run } = consumer();
    expect(await instance.decide(delivery({ body: Buffer.from('{}') }))).toEqual({ kind: 'dead', reason: 'invalid' });
    expect(await instance.decide(delivery({ location: 'hel' }))).toEqual({ kind: 'dead', reason: 'invalid' });
    expect(run).not.toHaveBeenCalled();
  });

  it('drops a job whose next slot is already due', async () => {
    const { instance, run } = consumer({ now: () => job.expiresAt + 1 });
    expect(await instance.decide(delivery())).toEqual({ kind: 'ack', reason: 'stale' });
    expect(run).not.toHaveBeenCalled();
  });

  it('releases the claim of a failed run and retries with backoff, then dead-letters', async () => {
    const run = vi.fn(() => Promise.reject(new Error('runner crashed')));
    const { instance, claims } = consumer({ runner: inProcessRunner(run), maxAttempts: 3 });
    expect(await instance.decide(delivery())).toEqual({ kind: 'defer', reason: 'failed', attempt: 1, delayMs: 500 });
    expect(await claims.remainingMs(job.key)).toBe(0);
    expect(await instance.decide(delivery({ attempt: 1 }))).toEqual({
      kind: 'defer',
      reason: 'failed',
      attempt: 2,
      delayMs: 1_000,
    });
    expect(await instance.decide(delivery({ attempt: 2 }))).toEqual({ kind: 'dead', reason: 'attempts' });
  });

  it('retries when the result cannot be written', async () => {
    const writer = memoryWriter();
    writer.write.mockRejectedValueOnce(new Error('database down'));
    const { instance, run } = consumer({ writer });
    expect(await instance.decide(delivery())).toMatchObject({ kind: 'defer', reason: 'failed', attempt: 1 });
    expect(await instance.decide(delivery({ attempt: 1 }))).toEqual({ kind: 'ack', reason: 'done' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(writer.written.size).toBe(1);
  });

  it('acknowledges the result of a deleted check without retrying', async () => {
    const writer = memoryWriter();
    writer.write.mockResolvedValueOnce('gone');
    const { instance } = consumer({ writer });
    expect(await instance.decide(delivery())).toEqual({ kind: 'ack', reason: 'gone' });
  });

  it('aborts a run that outlives its timeout and margin', async () => {
    const run = vi.fn(
      (_job: RunJob, signal: AbortSignal) =>
        new Promise<RunResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { instance } = consumer({ runner: inProcessRunner(run), marginMs: 5 });
    const short = { ...job, timeoutMs: 5 };
    expect(await instance.decide(delivery({ body: encodeJob(short) }))).toMatchObject({ kind: 'defer', reason: 'failed' });
  });
});
