// The stop order and the failure paths of startWorker (T-293), with every collaborator replaced: no database, broker or Redis.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from './config.ts';
import type { Logger } from './logger.ts';

const h = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    latch: null as Promise<void> | null,
    stopFails: {} as Record<string, unknown>,
    hasStopFail: new Set<string>(),
    brokerStart: null as Error | null,
    brokerClose: null as Error | null,
    janitorOptions: [] as unknown[],
    hangs: 'scheduler',
    /** The scope janitor (T-238): its options, its runs, and a run that waits for `scopeLatch`. */
    scopeOptions: [] as unknown[],
    scopeRuns: 0,
    scopeLatch: null as Promise<void> | null,
    scopeAborted: false,
    scopeFail: null as Error | null,
    /** The domain re-verification (T-277): its options and the settings of its probe. */
    reverifyOptions: [] as unknown[],
    probeSettings: [] as unknown[],
  };
  const producer = (name: string) =>
    class {
      start(): void {}
      async stop(): Promise<void> {
        state.calls.push(`${name}.stop`);
        if (name === state.hangs && state.latch !== null) await state.latch;
        if (state.hasStopFail.has(name)) throw state.stopFails[name];
      }
    };
  return { state, producer };
});

vi.mock('./amqp/broker.ts', () => ({
  Broker: class {
    start(): Promise<void> {
      return h.state.brokerStart === null ? Promise.resolve() : Promise.reject(h.state.brokerStart);
    }
    close(): Promise<void> {
      h.state.calls.push('broker.close');
      return h.state.brokerClose === null ? Promise.resolve() : Promise.reject(h.state.brokerClose);
    }
  },
}));
vi.mock('./jobs/agent-consumer.ts', () => ({
  AgentResultConsumer: class {
    stop(graceMs: number): Promise<void> {
      h.state.calls.push(`agentResults.stop:${graceMs}`);
      return Promise.resolve();
    }
  },
}));
vi.mock('./schedule/scheduler.ts', () => ({ Scheduler: h.producer('scheduler') }));
vi.mock('./incidents/sweep.ts', () => ({ RoundSweeper: h.producer('sweeper') }));
vi.mock('./checks/heartbeat/sweep.ts', () => ({ HeartbeatSweep: h.producer('heartbeat') }));
vi.mock('./agents/sweep.ts', () => ({ AgentOfflineSweep: h.producer('agentSweep') }));
vi.mock('./escalation/timer.ts', () => ({ EscalationTimer: h.producer('escalation') }));
vi.mock('./oncall/expiry.ts', () => ({ SwapExpirySweep: h.producer('swapExpiry') }));
vi.mock('./jobs/janitor/janitor.ts', () => {
  const Base = h.producer('janitor');
  return {
    Janitor: class extends Base {
      constructor(options: unknown) {
        super();
        h.state.janitorOptions.push(options);
      }
    },
    janitorDatabases: () => ({}),
  };
});
vi.mock('./janitor/scopes.ts', () => ({
  ScopeJanitor: class {
    constructor(options: unknown) {
      h.state.scopeOptions.push(options);
    }
    async run(signal: AbortSignal): Promise<void> {
      h.state.scopeRuns += 1;
      if (h.state.scopeLatch !== null) {
        // A company in flight: it ends when the stop aborts it (the statement is cancelled), after `scopeLatch` (its rollback).
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        h.state.scopeAborted = signal.aborted;
        await h.state.scopeLatch;
        throw new Error('cancelled');
      }
      if (h.state.scopeFail !== null) throw h.state.scopeFail;
    }
  },
}));
vi.mock('./domains/sweep.ts', () => {
  const Base = h.producer('reverify');
  return {
    ReverifySweep: class extends Base {
      constructor(options: unknown) {
        super();
        h.state.reverifyOptions.push(options);
      }
    },
  };
});
vi.mock('./domains/probe.ts', () => ({
  productionProofProbe: (settings: unknown) => {
    h.state.probeSettings.push(settings);
    return { look: () => Promise.resolve('unreachable') };
  },
}));
vi.mock('./notifier/email/email.ts', () => ({ EmailSender: class {} }));
vi.mock('./notifier/core/index.ts', () => ({
  startNotifier: () => ({
    stop: () => Promise.resolve(),
    relay: { stop: h.producer('relay').prototype.stop.bind({}) },
    consumer: {
      stop: () => {
        h.state.calls.push('consumer.stop');
        return Promise.resolve();
      },
    },
  }),
}));
vi.mock('@dozor/database/client', () => ({
  createAppDatabase: () => ({
    close: () => {
      h.state.calls.push('app.close');
      return Promise.resolve();
    },
  }),
  createSystemDatabase: () => ({
    close: () => {
      h.state.calls.push('system.close');
      return Promise.resolve();
    },
  }),
}));

const { JANITOR_SCOPE_TIMEOUT_MS, SCOPE_JANITOR_COMPANIES, SCOPE_JANITOR_TICK_MS, ScopeJanitorTimer, startWorker } = await import('./worker.ts');

const config = {
  appDatabase: {},
  systemDatabase: {},
  amqpUrl: 'amqp://localhost',
  redisUrl: 'redis://localhost',
  locations: [],
  scheduler: true,
  prefetch: 4,
  notifier: { email: { mailer: {}, messageIdDomain: 'notify.example' }, webhook: null, push: { apns: null, fcm: null } },
  janitor: { heartbeatRunsRetentionMs: 30 * 86_400_000, companiesPerTick: 250 },
  domainReverify: { intervalMs: 6 * 3_600_000, graceMs: 72 * 3_600_000, denyCidrs: ['203.0.113.0/24'] },
} as unknown as WorkerConfig;

function logger(): Logger & { readonly errors: string[] } {
  const errors: string[] = [];
  return {
    errors,
    info: () => undefined,
    warn: () => undefined,
    error: (event: string) => {
      errors.push(event);
    },
  };
}

const deps = (log: Logger) => ({
  logger: log,
  runner: { close: () => { h.state.calls.push('runner.close'); return Promise.resolve(); } } as never,
  mailer: () => ({ close: () => { h.state.calls.push('mailer.close'); return Promise.resolve(); } }) as never,
});

beforeEach(() => {
  h.state.calls.length = 0;
  h.state.latch = null;
  h.state.stopFails = {};
  h.state.hasStopFail.clear();
  h.state.brokerStart = null;
  h.state.brokerClose = null;
  h.state.janitorOptions.length = 0;
  h.state.hangs = 'scheduler';
  h.state.scopeOptions.length = 0;
  h.state.scopeRuns = 0;
  h.state.scopeLatch = null;
  h.state.scopeAborted = false;
  h.state.scopeFail = null;
  h.state.reverifyOptions.length = 0;
  h.state.probeSettings.length = 0;
});

const PRODUCERS = ['scheduler.stop', 'sweeper.stop', 'heartbeat.stop', 'agentSweep.stop', 'escalation.stop', 'swapExpiry.stop', 'janitor.stop', 'reverify.stop', 'relay.stop'];

describe('worker close(): producers', () => {
  it('a producer whose stop() hangs does not delay the stop calls of the others; consumers wait for it', async () => {
    let release = (): void => undefined;
    h.state.latch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = await startWorker(config, deps(logger()));
    const closing = worker.close(10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // the scheduler hangs; the others were told to stop at once, and nothing after the producers has started
    expect([...h.state.calls].sort()).toEqual([...PRODUCERS].sort());
    release();
    await closing;
    expect(h.state.calls.slice(0, PRODUCERS.length).sort()).toEqual([...PRODUCERS].sort());
    expect(h.state.calls.slice(PRODUCERS.length)).toEqual(['agentResults.stop:10', 'consumer.stop', 'runner.close', 'mailer.close', 'broker.close', 'system.close', 'app.close']);
  });

  it('logs each failure under its own event and rethrows the first one', async () => {
    h.state.hasStopFail.add('sweeper').add('escalation');
    h.state.stopFails['sweeper'] = new Error('sweeper down');
    h.state.stopFails['escalation'] = new Error('escalation down');
    const log = logger();
    const worker = await startWorker(config, deps(log));
    await expect(worker.close(10)).rejects.toThrow('sweeper down');
    expect(log.errors).toEqual(expect.arrayContaining(['worker.sweeper_stop_failed', 'worker.escalation_stop_failed']));
    // the rest still closed
    expect(h.state.calls).toEqual(expect.arrayContaining(['consumer.stop', 'runner.close', 'mailer.close', 'broker.close', 'app.close']));
  });

  it('rethrows an undefined rejection as it is', async () => {
    h.state.hasStopFail.add('heartbeat');
    h.state.stopFails['heartbeat'] = undefined;
    const log = logger();
    const worker = await startWorker(config, deps(log));
    await expect(worker.close(10)).rejects.toBeUndefined();
    expect(log.errors).toEqual(['worker.heartbeat_stop_failed']);
    expect(h.state.calls).toContain('app.close');
  });
});

describe('worker close(): the consumer of agent results (T-215)', () => {
  it('is stopped once, in the consumers step with the grace: after the producers, with the delivery consumer, before the runner and the broker', async () => {
    const worker = await startWorker(config, deps(logger()));
    await worker.close(7_000);
    await worker.close(7_000);
    expect(h.state.calls.filter((call) => call.startsWith('agentResults.stop'))).toEqual(['agentResults.stop:7000']);
    const at = (call: string): number => h.state.calls.indexOf(call);
    for (const producer of PRODUCERS) expect(at(producer)).toBeLessThan(at('agentResults.stop:7000'));
    expect(at('agentResults.stop:7000')).toBeLessThan(at('runner.close'));
    expect(at('consumer.stop')).toBeLessThan(at('runner.close'));
    expect(at('agentResults.stop:7000')).toBeLessThan(at('broker.close'));
  });

  it('is part of the running worker, and both consumers are stopped in the same step, right after the producers', async () => {
    const worker = await startWorker(config, deps(logger()));
    expect(worker.agentResults).toBeDefined();
    const closing = worker.close(10);
    await closing;
    const consumers = h.state.calls.slice(PRODUCERS.length, PRODUCERS.length + 2).sort();
    expect(consumers).toEqual(['agentResults.stop:10', 'consumer.stop']);
  });
});

describe('startWorker: a failed start', () => {
  it('a broker.close that fails still closes the mailer, the runner and the databases, and the start error is thrown', async () => {
    h.state.brokerStart = new Error('no broker');
    h.state.brokerClose = new Error('close refused');
    const log = logger();
    await expect(startWorker(config, deps(log))).rejects.toThrow('no broker');
    expect(log.errors).toContain('worker.broker_close_failed');
    expect(h.state.calls).toEqual(['agentResults.stop:0', 'broker.close', 'mailer.close', 'runner.close', 'system.close', 'app.close']);
  });

  it('the consumer of agent results is stopped exactly once, before the broker closes (T-215)', async () => {
    h.state.brokerStart = new Error('no broker');
    await expect(startWorker(config, deps(logger()))).rejects.toThrow('no broker');
    expect(h.state.calls.filter((call) => call.startsWith('agentResults.stop'))).toEqual(['agentResults.stop:0']);
    expect(h.state.calls.indexOf('agentResults.stop:0')).toBeLessThan(h.state.calls.indexOf('broker.close'));
  });
});

describe('the swap expiry sweep and the janitor (T-260)', () => {
  it('the janitor gets the heartbeat window and the companies per tick of the configuration, with every answered parameter', async () => {
    const worker = await startWorker(config, deps(logger()));
    expect(worker.janitor).not.toBeNull();
    expect(worker.swapExpiry).not.toBeNull();
    expect(h.state.janitorOptions).toHaveLength(1);
    expect(h.state.janitorOptions[0]).toMatchObject({
      params: { heartbeatRunsRetentionMs: 30 * 86_400_000, orphanCloseDays: 7, roundsRetentionMs: 30 * 86_400_000, keepNewestRounds: 60 },
      companiesPerTick: 250,
    });
    await worker.close(10);
  });

  it('no janitor without its configuration (WORKER_SCHEDULER=off, or a configuration built before T-260); none without the scheduler', async () => {
    for (const variant of [{ ...config, janitor: null }, { ...config, janitor: undefined }, { ...config, scheduler: false }]) {
      h.state.calls.length = 0;
      const worker = await startWorker(variant as WorkerConfig, deps(logger()));
      expect(worker.janitor).toBeNull();
      await worker.close(10);
      expect(h.state.calls).not.toContain('janitor.stop');
    }
    expect(h.state.janitorOptions).toEqual([]);
  });

  for (const name of ['janitor', 'swapExpiry'] as const) {
    it(`close() awaits the stop of the ${name} before the consumers, the databases and the broker`, async () => {
      let release = (): void => undefined;
      h.state.hangs = name;
      h.state.latch = new Promise<void>((resolve) => {
        release = resolve;
      });
      const worker = await startWorker(config, deps(logger()));
      const closing = worker.close(10);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.state.calls).toContain(`${name}.stop`);
      expect(h.state.calls).not.toContain('consumer.stop');
      expect(h.state.calls).not.toContain('app.close');
      release();
      await closing;
      expect(h.state.calls.indexOf(`${name}.stop`)).toBeLessThan(h.state.calls.indexOf('consumer.stop'));
      expect(h.state.calls.at(-1)).toBe('app.close');
    });
  }

  it('a janitor whose stop fails is logged under its own event; the rest still closes', async () => {
    h.state.hasStopFail.add('janitor');
    h.state.stopFails['janitor'] = new Error('janitor down');
    const log = logger();
    const worker = await startWorker(config, deps(log));
    await expect(worker.close(10)).rejects.toThrow('janitor down');
    expect(log.errors).toEqual(['worker.janitor_stop_failed']);
    expect(h.state.calls).toEqual(expect.arrayContaining(['consumer.stop', 'broker.close', 'app.close']));
  });
});

describe('the scope janitor of archived environments (T-177, wired by T-238)', () => {
  it('runs with the janitor on the scheduler instance, small runs within the stop budget', async () => {
    const worker = await startWorker(config, deps(logger()));
    expect(worker.scopeJanitor).not.toBeNull();
    expect(h.state.scopeOptions).toHaveLength(1);
    expect(h.state.scopeOptions[0]).toMatchObject({ companiesPerRun: SCOPE_JANITOR_COMPANIES, scopeTimeoutMs: JANITOR_SCOPE_TIMEOUT_MS });
    // The first run starts at once.
    expect(h.state.scopeRuns).toBe(1);
    await worker.close(10);
  });

  it('none without the janitor configuration or without the scheduler', async () => {
    for (const variant of [{ ...config, janitor: null }, { ...config, janitor: undefined }, { ...config, scheduler: false }]) {
      const worker = await startWorker(variant as WorkerConfig, deps(logger()));
      expect(worker.scopeJanitor).toBeNull();
      await worker.close(10);
    }
    expect(h.state.scopeOptions).toEqual([]);
    expect(h.state.scopeRuns).toBe(0);
  });

  it('close() aborts the run in flight, waits for it to end before the consumers and the databases, and logs no failure for it', async () => {
    let release = (): void => undefined;
    h.state.scopeLatch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const log = logger();
    const worker = await startWorker(config, deps(log));
    expect(h.state.scopeAborted).toBe(false);
    const closing = worker.close(10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The run was told to stop at once, and close() still waits for it to end.
    expect(h.state.scopeAborted).toBe(true);
    expect(h.state.calls).not.toContain('consumer.stop');
    expect(h.state.calls).not.toContain('app.close');
    release();
    await closing;
    expect(h.state.calls.at(-1)).toBe('app.close');
    // No second run after the stop; the run ended by the stop is no failure.
    expect(h.state.scopeRuns).toBe(1);
    expect(log.errors.filter((event) => event.includes('scope'))).toEqual([]);
  });

  it('a failed run is logged under its own event and the worker still stops cleanly', async () => {
    h.state.scopeFail = new Error('scopes down');
    const log = logger();
    const worker = await startWorker(config, deps(log));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await worker.close(10);
    // (the realtime relay of the mocked databases may log too; only the scope janitor matters here)
    expect(log.errors.filter((event) => event.includes('scope'))).toEqual(['janitor.scopes_tick_failed']);
  });
});

describe('ScopeJanitorTimer', () => {
  it('runs again tickMs after a run ended, also after a failure, and never after stop()', async () => {
    vi.useFakeTimers();
    try {
      const log = logger();
      let runs = 0;
      const timer = new ScopeJanitorTimer(
        {
          run: () => {
            runs += 1;
            return runs === 2 ? Promise.reject(new Error('down')) : Promise.resolve();
          },
        },
        log,
        1_000,
      );
      timer.start();
      timer.start();
      expect(runs).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(runs).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toBe(3);
      expect(log.errors).toEqual(['janitor.scopes_tick_failed']);
      await timer.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runs).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a tick that is not a positive whole number of ms', () => {
    for (const tick of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ScopeJanitorTimer({ run: () => Promise.resolve() }, logger(), tick)).toThrow(RangeError);
    }
    expect(SCOPE_JANITOR_TICK_MS).toBe(60_000);
  });
});

describe('the domain re-verification (T-277)', () => {
  it('runs with the scheduler with the interval, the grace and the deny list of the configuration', async () => {
    const worker = await startWorker(config, deps(logger()));
    expect(worker.domainReverify).not.toBeNull();
    expect(h.state.reverifyOptions).toHaveLength(1);
    expect(h.state.reverifyOptions[0]).toMatchObject({ params: { intervalMs: 6 * 3_600_000, graceMs: 72 * 3_600_000 } });
    expect(h.state.probeSettings).toEqual([{ denyCidrs: ['203.0.113.0/24'], resolvers: [{ address: '1.1.1.1', port: 53 }, { address: '1.0.0.1', port: 53 }] }]);
    await worker.close(10);
    expect(h.state.calls).toContain('reverify.stop');
  });

  it('none without its configuration (WORKER_SCHEDULER=off, or a configuration built before T-277) or without the scheduler', async () => {
    for (const variant of [{ ...config, domainReverify: null }, { ...config, domainReverify: undefined }, { ...config, scheduler: false }]) {
      h.state.calls.length = 0;
      const worker = await startWorker(variant as WorkerConfig, deps(logger()));
      expect(worker.domainReverify).toBeNull();
      await worker.close(10);
      expect(h.state.calls).not.toContain('reverify.stop');
    }
    expect(h.state.reverifyOptions).toEqual([]);
  });

  it('close() stops it with the other producers and waits for its stop before the consumers, the databases and the broker', async () => {
    let release = (): void => undefined;
    h.state.hangs = 'reverify';
    h.state.latch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = await startWorker(config, deps(logger()));
    const closing = worker.close(10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([...h.state.calls].sort()).toEqual([...PRODUCERS].sort());
    expect(h.state.calls).not.toContain('consumer.stop');
    release();
    await closing;
    expect(h.state.calls.indexOf('reverify.stop')).toBeLessThan(h.state.calls.indexOf('consumer.stop'));
    expect(h.state.calls.at(-1)).toBe('app.close');
  });

  it('a stop that fails is logged under its own event; the rest still closes', async () => {
    h.state.hasStopFail.add('reverify');
    h.state.stopFails['reverify'] = new Error('reverify down');
    const log = logger();
    const worker = await startWorker(config, deps(log));
    await expect(worker.close(10)).rejects.toThrow('reverify down');
    expect(log.errors).toEqual(['worker.domain_reverify_stop_failed']);
    expect(h.state.calls).toEqual(expect.arrayContaining(['consumer.stop', 'broker.close', 'app.close']));
  });
});
