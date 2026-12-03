import { afterEach, describe, expect, it, vi } from 'vitest';
import { jitterMs } from '@dozor/core/checks';
import { AddressGate, agentPolicy } from '../checks/network.ts';
import type { RunContext, RunOutput } from '../checks/runners.ts';
import { silentLogger } from '../log/log.ts';
import type { AgentCheck } from './kinds.ts';
import { MemoryLimiter, RUN_MEMORY } from './limiter.ts';
import { Scheduler, type FinishedRun } from './scheduler.ts';
import { SecretStore } from './secrets.ts';
import { StateStore } from './state.ts';

const ENV = '22222222-2222-4222-8222-222222222222';
const id = (n: number): string => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const check = (n: number, extra: Partial<AgentCheck> = {}): AgentCheck =>
  ({
    id: id(n),
    kind: 'tcp',
    env_ids: [ENV],
    targets: [{ env_id: ENV, base_url: null }],
    interval_s: 10,
    timeout_ms: 1000,
    config: { host: 'db.internal', port: 5432 },
    ...extra,
  }) as AgentCheck;

const ok = (state: unknown = null): RunOutput => ({ raw: { family: 'agent', kind: 'tcp', code: 'internal_error', params: {} }, state, dial: null });

function setup(run: (context: RunContext) => Promise<RunOutput>, budget = 1024 * 1024 * 1024) {
  const results: FinishedRun[] = [];
  const states = new StateStore({ maxBytes: 10_000, maxTotalBytes: 100_000 });
  const secrets = new SecretStore();
  const limiter = new MemoryLimiter(budget, 64);
  const scheduler = new Scheduler({
    limiter,
    run,
    gate: new AddressGate(agentPolicy(['10.0.0.0/8'], [])),
    secrets,
    states,
    onResult: (r) => results.push(r),
    log: silentLogger,
  });
  return { scheduler, results, states, secrets, limiter };
}

afterEach(() => {
  vi.useRealTimers();
});

/** Stops with fake or real timers alike. */
async function stopped(scheduler: Scheduler): Promise<number> {
  const stopping = scheduler.stop(10);
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(20);
  return stopping;
}

describe('scheduler', () => {
  it('runs each check on its grid with the jitter of its id', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const starts: number[] = [];
    const { scheduler, results } = setup((context) => {
      starts.push(Date.now());
      expect(context.check.id).toBe(id(1));
      return Promise.resolve(ok());
    });
    scheduler.apply([check(1)]);
    await vi.advanceTimersByTimeAsync(35_000);
    const offset = jitterMs(id(1), 10);
    expect(starts.length).toBe(3);
    for (const at of starts) expect(at % 10_000).toBe(offset);
    expect(results).toHaveLength(3);
    await stopped(scheduler);
  });

  it('never runs one check twice at once: a slot during a run is skipped', async () => {
    vi.useFakeTimers({ now: 0 });
    let active = 0;
    let most = 0;
    const { scheduler } = setup(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 25_000));
      active -= 1;
      return ok();
    });
    scheduler.apply([check(1, { timeout_ms: 30_000 })]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(most).toBe(1);
    expect(scheduler.skippedOf(id(1))).toBeGreaterThan(0);
    // run_now while it runs is refused too
    expect(scheduler.runningCount).toBe(1);
    expect(scheduler.runNow(id(1))).toBe(false);
    await stopped(scheduler);
  });

  it('limits parallel runs by memory', async () => {
    vi.useFakeTimers({ now: 0 });
    let active = 0;
    let most = 0;
    const { scheduler } = setup(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 500));
      active -= 1;
      return ok();
    }, RUN_MEMORY.kafka * 2);
    const kafka = (n: number) => check(n, { kind: 'kafka', config: { brokers: ['k:9092'], tls: false, min_brokers: 1, groups: '*', max_lag: 1 } });
    scheduler.apply([kafka(1), kafka(2), kafka(3), kafka(4), kafka(5)]);
    for (let i = 1; i <= 5; i += 1) scheduler.runNow(id(i));
    await vi.advanceTimersByTimeAsync(5000);
    expect(most).toBe(2);
    await stopped(scheduler);
  });

  it('passes the state of the previous run and drops it with the check', async () => {
    vi.useFakeTimers({ now: 0 });
    const seen: unknown[] = [];
    let n = 0;
    const { scheduler, states } = setup((context) => {
      seen.push(context.previous);
      n += 1;
      return Promise.resolve(ok({ run: n }));
    });
    scheduler.apply([check(1)]);
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(1);
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([null, { run: 1 }]);
    // a changed config: the state belongs to another target
    scheduler.apply([check(1, { config: { host: 'other.internal', port: 5432 } })]);
    expect(states.get(id(1), ENV)).toBeNull();
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(1);
    expect(states.get(id(1), ENV)).toEqual({ run: 3 });
    scheduler.apply([]);
    expect(states.size).toBe(0);
    expect(scheduler.size).toBe(0);
    await stopped(scheduler);
  });

  it('aborts the run of a removed check and sends nothing for it', async () => {
    vi.useFakeTimers({ now: 0 });
    let aborted = false;
    const { scheduler, results } = setup(
      (context) =>
        new Promise((resolve) => {
          context.signal.addEventListener('abort', () => {
            aborted = true;
            resolve(ok());
          });
        }),
    );
    scheduler.apply([check(1)]);
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(1);
    scheduler.apply([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(results).toHaveLength(0);
  });

  it('a run of the old config neither saves its state nor sends its result after the config changed', async () => {
    let finish: (output: RunOutput) => void = () => undefined;
    let aborted = false;
    const { scheduler, results, states } = setup(
      (context) =>
        new Promise((resolve) => {
          context.signal.addEventListener('abort', () => (aborted = true));
          // a checker that ignores the abort and ends later with a state of the old target
          finish = resolve;
        }),
    );
    scheduler.apply([check(1)]);
    scheduler.runNow(id(1));
    await new Promise((r) => setTimeout(r, 5));
    scheduler.apply([check(1, { config: { host: 'other.internal', port: 5432 } })]);
    expect(aborted).toBe(true);
    finish(ok({ old: true }));
    await new Promise((r) => setTimeout(r, 5));
    expect(states.get(id(1), ENV)).toBeNull();
    expect(results).toHaveLength(0);
    await stopped(scheduler);
  });

  it('reports a run that outlives its deadline and keeps its slot until it ends', async () => {
    vi.useFakeTimers({ now: 0 });
    let finish: () => void = () => undefined;
    const { scheduler, results } = setup(() => new Promise((resolve) => (finish = () => resolve(ok()))));
    scheduler.apply([check(1, { timeout_ms: 1000, interval_s: 3600 })]);
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(7000);
    expect(results.map((r) => (r.output.raw.family === 'agent' ? r.output.raw.code : null))).toEqual(['run_stuck']);
    expect(scheduler.runNow(id(1))).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(scheduler.runNow(id(1))).toBe(true);
    await stopped(scheduler);
  });

  it('stop: no new runs, running ones aborted, waits at most the bound', async () => {
    const { scheduler } = setup((context) => new Promise((resolve) => context.signal.addEventListener('abort', () => setTimeout(() => resolve(ok()), 20))));
    scheduler.apply([check(1), check(2)]);
    scheduler.runNow(id(1));
    scheduler.runNow(id(2));
    await new Promise((r) => setTimeout(r, 5));
    expect(await scheduler.stop(1000)).toBe(0);
    expect(scheduler.runNow(id(1))).toBe(false);

    const stubborn = setup(() => new Promise(() => undefined));
    stubborn.scheduler.apply([check(3)]);
    stubborn.scheduler.runNow(id(3));
    await new Promise((r) => setTimeout(r, 5));
    const started = Date.now();
    expect(await stubborn.scheduler.stop(100)).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('gives each environment of a check its secrets', async () => {
    const OTHER = '33333333-3333-4333-8333-333333333333';
    // fake clock just after the grid slot of the check: the scheduled run (next slot is ~10 s away) cannot join the manual one
    vi.useFakeTimers({ now: 1_000_000 + jitterMs(id(1), 10) + 1 });
    const got: (string | undefined)[] = [];
    const { scheduler, secrets } = setup((context) => {
      got.push(context.secret('pg'));
      return Promise.resolve(ok());
    });
    secrets.set({ name: 'pg', envId: ENV }, 'env-value');
    secrets.set({ name: 'pg', envId: null }, 'org-value');
    scheduler.apply([check(1, { env_ids: [ENV, OTHER], targets: [{ env_id: ENV, base_url: null }, { env_id: OTHER, base_url: null }] })]);
    scheduler.runNow(id(1));
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toEqual(['env-value', 'org-value']);
    await stopped(scheduler);
  });
});
