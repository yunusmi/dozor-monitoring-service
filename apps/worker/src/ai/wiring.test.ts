// The wiring of the AI summary sweep into startWorker (T-082): it starts with the scheduler when a region has a provider, and every stop
// path stops it. Every collaborator is replaced: no database, broker or Redis.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from '../config.ts';
import type { Logger } from '../logger.ts';

const h = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    aiStarts: [] as unknown[],
    aiStopFails: null as Error | null,
    aiLatch: null as Promise<void> | null,
    janitorThrows: null as Error | null,
  };
  const producer = (name: string) =>
    class {
      start(): void {}
      stop(): Promise<void> {
        state.calls.push(`${name}.stop`);
        return Promise.resolve();
      }
    };
  return { state, producer };
});

vi.mock('../amqp/broker.ts', () => ({
  Broker: class {
    start(): Promise<void> {
      return Promise.resolve();
    }
    close(): Promise<void> {
      h.state.calls.push('broker.close');
      return Promise.resolve();
    }
  },
}));
vi.mock('../jobs/agent-consumer.ts', () => ({
  AgentResultConsumer: class {
    stop(): Promise<void> {
      h.state.calls.push('agentResults.stop');
      return Promise.resolve();
    }
  },
}));
vi.mock('../notifier/realtime/relay.ts', () => ({ RealtimeRelay: h.producer('realtime'), realtimePublisher: () => ({}) }));
vi.mock('../schedule/scheduler.ts', () => ({ Scheduler: h.producer('scheduler') }));
vi.mock('../incidents/sweep.ts', () => ({ RoundSweeper: h.producer('sweeper') }));
vi.mock('../checks/heartbeat/sweep.ts', () => ({ HeartbeatSweep: h.producer('heartbeat') }));
vi.mock('../agents/sweep.ts', () => ({ AgentOfflineSweep: h.producer('agentSweep') }));
vi.mock('../escalation/timer.ts', () => ({ EscalationTimer: h.producer('escalation') }));
vi.mock('../oncall/expiry.ts', () => ({ SwapExpirySweep: h.producer('swapExpiry') }));
vi.mock('../jobs/janitor/janitor.ts', () => {
  const Base = h.producer('janitor');
  return {
    Janitor: class extends Base {
      constructor() {
        super();
        if (h.state.janitorThrows !== null) throw h.state.janitorThrows;
      }
    },
    janitorDatabases: () => ({}),
  };
});
vi.mock('../janitor/scopes.ts', () => ({
  ScopeJanitor: class {
    run(): Promise<void> {
      return Promise.resolve();
    }
  },
}));
vi.mock('./summaries.ts', () => ({
  // As the real one: null when no region has a provider, else a started sweep.
  startAiSummaries: (options: { readonly settings: { readonly ru: unknown; readonly eu: unknown } }) => {
    h.state.aiStarts.push(options);
    if (options.settings.ru === null && options.settings.eu === null) return null;
    return {
      stop: async (): Promise<void> => {
        h.state.calls.push('ai.stop');
        if (h.state.aiLatch !== null) await h.state.aiLatch;
        if (h.state.aiStopFails !== null) throw h.state.aiStopFails;
      },
    };
  },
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

const { startWorker } = await import('../worker.ts');

const ON = { ru: null, eu: { kind: 'fake' }, problems: [] };
const base = {
  appDatabase: {},
  systemDatabase: {},
  amqpUrl: 'amqp://localhost',
  redisUrl: 'redis://localhost',
  locations: [],
  scheduler: true,
  prefetch: 4,
  notifier: null,
  janitor: { heartbeatRunsRetentionMs: 30 * 86_400_000, companiesPerTick: 250 },
  ai: ON,
};
const configOf = (patch: Record<string, unknown> = {}): WorkerConfig => ({ ...base, ...patch }) as unknown as WorkerConfig;

function logger(): Logger & { readonly errors: string[]; readonly started: unknown[] } {
  const errors: string[] = [];
  const started: unknown[] = [];
  return {
    errors,
    started,
    info: (event: string, fields?: unknown) => {
      if (event === 'worker.started') started.push(fields);
    },
    warn: () => undefined,
    error: (event: string) => {
      errors.push(event);
    },
  };
}

const deps = (log: Logger) => ({ logger: log, runner: null, aiTickMs: 1234, now: () => 42 });

beforeEach(() => {
  h.state.calls.length = 0;
  h.state.aiStarts.length = 0;
  h.state.aiStopFails = null;
  h.state.aiLatch = null;
  h.state.janitorThrows = null;
});

describe('startWorker: the AI summary sweep (T-082)', () => {
  it('starts with the scheduler, with the settings of the configuration, the tick and the clock of the deps', async () => {
    const log = logger();
    const worker = await startWorker(configOf(), deps(log));
    expect(worker.aiSummaries).not.toBeNull();
    expect(h.state.aiStarts).toHaveLength(1);
    expect(h.state.aiStarts[0]).toMatchObject({ settings: ON, tickMs: 1234 });
    expect(log.started[0]).toMatchObject({ aiSummaries: true });
    await worker.close(10);
  });

  it('none without the scheduler; null without a provider or without the AI configuration (built before T-082)', async () => {
    const off = await startWorker(configOf({ scheduler: false }), deps(logger()));
    expect(off.aiSummaries).toBeNull();
    expect(h.state.aiStarts).toEqual([]);
    await off.close(10);
    for (const ai of [{ ru: null, eu: null, problems: [] }, undefined]) {
      h.state.calls.length = 0;
      const log = logger();
      const worker = await startWorker(configOf({ ai }), deps(log));
      expect(worker.aiSummaries).toBeNull();
      expect(log.started[0]).toMatchObject({ aiSummaries: false });
      await worker.close(10);
      expect(h.state.calls).not.toContain('ai.stop');
    }
  });

  it('close() stops it with the other producers, before the consumers, the broker and the databases', async () => {
    let release = (): void => undefined;
    h.state.aiLatch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = await startWorker(configOf(), deps(logger()));
    const closing = worker.close(10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.state.calls).toContain('ai.stop');
    expect(h.state.calls).toContain('escalation.stop');
    expect(h.state.calls).not.toContain('agentResults.stop');
    release();
    await closing;
    const at = (name: string): number => h.state.calls.indexOf(name);
    expect(at('ai.stop')).toBeLessThan(at('agentResults.stop'));
    expect(at('agentResults.stop')).toBeLessThan(at('broker.close'));
    expect(h.state.calls.at(-1)).toBe('app.close');
  });

  it('a stop that fails is logged under its own event and thrown; the rest still closes', async () => {
    h.state.aiStopFails = new Error('ai down');
    const log = logger();
    const worker = await startWorker(configOf(), deps(log));
    await expect(worker.close(10)).rejects.toThrow('ai down');
    expect(log.errors).toEqual(['worker.ai_summaries_stop_failed']);
    expect(h.state.calls).toEqual(expect.arrayContaining(['agentResults.stop', 'broker.close', 'system.close', 'app.close']));
  });

  it('a start that fails after it was started stops it before the broker and the databases close', async () => {
    h.state.janitorThrows = new Error('janitor refused');
    await expect(startWorker(configOf(), deps(logger()))).rejects.toThrow('janitor refused');
    const at = (name: string): number => h.state.calls.indexOf(name);
    expect(at('ai.stop')).toBeGreaterThanOrEqual(0);
    expect(at('ai.stop')).toBeLessThan(at('broker.close'));
    expect(h.state.calls.filter((call) => call === 'ai.stop')).toHaveLength(1);
  });
});
