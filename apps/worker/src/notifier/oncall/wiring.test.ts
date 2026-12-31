// T-340: the wiring of the T-328 jobs in startWorker (worker.ts), with every collaborator
// replaced (no database, broker or Redis): started with the INTERIM policies where the relay runs, stopped with the producers before the
// databases close, stopped when a later step of the start fails, never started when the switch is off. The real run is the worker
// integration test of this folder (worker.integration.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from '../../config.ts';
import type { Logger } from '../../logger.ts';

const h = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    options: {} as Record<string, unknown>,
    stopFails: new Set<string>(),
    brokerStart: null as Error | null,
    notifierDeps: null as unknown,
  };
  const job = (name: string) =>
    class {
      constructor(options: unknown) {
        state.options[name] = options;
      }
      start(): void {
        state.calls.push(`${name}.start`);
      }
      async stop(): Promise<void> {
        state.calls.push(`${name}.stop`);
        await Promise.resolve();
        if (state.stopFails.has(name)) throw new Error(`${name} stop failed`);
      }
    };
  return { state, job };
});

vi.mock('../../amqp/broker.ts', () => ({
  Broker: class {
    start(): Promise<void> {
      return h.state.brokerStart === null ? Promise.resolve() : Promise.reject(h.state.brokerStart);
    }
    close(): Promise<void> {
      h.state.calls.push('broker.close');
      return Promise.resolve();
    }
  },
}));
vi.mock('../../jobs/agent-consumer.ts', () => ({ AgentResultConsumer: class { stop = () => Promise.resolve(); } }));
vi.mock('../realtime/relay.ts', () => ({ RealtimeRelay: h.job('realtime'), realtimePublisher: () => ({}) }));
vi.mock('../email/email.ts', () => ({ EmailSender: class {} }));
vi.mock('../digest/index.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DigestJob: h.job('digest'),
  ShiftReminderJob: h.job('reminders'),
  SloBurnJob: h.job('burn'),
}));
vi.mock('../core/index.ts', () => ({
  startNotifier: (deps: unknown) => {
    h.state.notifierDeps = deps;
    return {
      stop: () => Promise.resolve(),
      relay: { stop: () => Promise.resolve() },
      sweep: null,
      consumer: {
        stop: () => {
          h.state.calls.push('consumer.stop');
          return Promise.resolve();
        },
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

const { startWorker } = await import('../../worker.ts');
const { INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY } = await import('../digest/params.ts');
const { INTERIM_PERSON_NOTICE_POLICY } = await import('./params.ts');

const config = (scheduledSends: boolean | undefined): WorkerConfig =>
  ({
    appDatabase: {},
    systemDatabase: {},
    amqpUrl: 'amqp://localhost',
    redisUrl: 'redis://localhost',
    locations: [],
    scheduler: false,
    prefetch: 4,
    notifier: { email: null, webhook: null, push: { apns: null, fcm: null } },
    janitor: null,
    ...(scheduledSends === undefined ? {} : { scheduledSends }),
  }) as unknown as WorkerConfig;

function logger(): Logger & { readonly warned: string[]; readonly started: Record<string, unknown>[] } {
  const warned: string[] = [];
  const started: Record<string, unknown>[] = [];
  return {
    warned,
    started,
    info: (event, fields = {}) => {
      if (event === 'worker.started') started.push(fields);
    },
    warn: (event) => {
      warned.push(event);
    },
    error: () => undefined,
  };
}

beforeEach(() => {
  h.state.calls.length = 0;
  h.state.options = {};
  h.state.stopFails.clear();
  h.state.brokerStart = null;
  h.state.notifierDeps = null;
});

const JOBS = ['digest', 'reminders', 'burn'];

describe('the scheduled sends in startWorker (T-340)', () => {
  it('on: the three jobs start with the INTERIM policies on the databases of the notifier, and the notices get their policy', async () => {
    const log = logger();
    const worker = await startWorker(config(true), { logger: log, runner: null, scheduledTickMs: 250 });
    expect(h.state.calls.filter((c) => c.endsWith('.start') && c !== 'realtime.start')).toEqual(JOBS.map((j) => `${j}.start`));
    expect(h.state.options['digest']).toMatchObject({ policy: INTERIM_DIGEST_POLICY, burnPolicy: INTERIM_BURN_POLICY, tickMs: 250 });
    expect(h.state.options['reminders']).toMatchObject({ tickMs: 250 });
    expect(h.state.options['burn']).toMatchObject({ policy: INTERIM_BURN_POLICY, tickMs: 250 });
    for (const name of JOBS) expect(h.state.options[name]).toHaveProperty('system');
    expect(h.state.notifierDeps).toMatchObject({ notices: INTERIM_PERSON_NOTICE_POLICY });
    expect(worker.scheduledSends).not.toBeNull();
    expect(log.started[0]).toMatchObject({ scheduledSends: true });
    expect(log.warned).not.toContain('notifier.scheduled_sends_off');
    await worker.close(10);
    const calls = h.state.calls;
    for (const name of JOBS) {
      // every job stops before the consumers and before the databases close
      expect(calls.indexOf(`${name}.stop`)).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf(`${name}.stop`)).toBeLessThan(calls.indexOf('consumer.stop'));
      expect(calls.indexOf(`${name}.stop`)).toBeLessThan(calls.indexOf('app.close'));
      expect(calls.indexOf(`${name}.stop`)).toBeLessThan(calls.indexOf('system.close'));
    }
  });

  it('a job whose stop fails does not keep the others running or the databases open; the failure is thrown at the end', async () => {
    const worker = await startWorker(config(true), { logger: logger(), runner: null });
    h.state.stopFails.add('reminders');
    await expect(worker.close(10)).rejects.toThrow('reminders stop failed');
    expect(h.state.calls).toEqual(expect.arrayContaining(['digest.stop', 'reminders.stop', 'burn.stop', 'app.close', 'system.close']));
  });

  it.each([
    { digest: false, reminders: true, burn: false, enabled: ['reminders'] },
    { digest: false, reminders: false, burn: true, enabled: ['burn'] },
    { digest: false, reminders: true, burn: true, enabled: ['reminders', 'burn'] },
    { digest: true, reminders: false, burn: false, enabled: ['digest'] },
  ])('starts and closes just $enabled', async ({ digest, reminders, burn, enabled }) => {
    const log = logger();
    const worker = await startWorker({ ...config(digest), shiftReminders: reminders, sloBurnAlerts: burn }, { logger: log, runner: null });
    expect(log.started[0]).toMatchObject({ scheduledSends: true, dailyDigest: digest, shiftReminders: reminders, sloBurnAlerts: burn });
    expect(log.warned).not.toContain('notifier.scheduled_sends_off');
    expect(Object.keys(h.state.options).filter((name) => JOBS.includes(name))).toEqual(enabled);
    await worker.close(10);
    for (const phase of ['start', 'stop']) {
      expect(h.state.calls.filter((call) => JOBS.some((job) => call === job + '.' + phase))).toEqual(enabled.map((job) => job + '.' + phase));
    }
  });

  it('off (or absent, a configuration from before T-340): no job, and the start says so', async () => {
    for (const value of [false, undefined]) {
      h.state.calls.length = 0;
      const log = logger();
      const worker = await startWorker(config(value), { logger: log, runner: null });
      expect(worker.scheduledSends).toBeNull();
      expect(h.state.calls.filter((c) => JOBS.some((j) => c.startsWith(j)))).toEqual([]);
      expect(log.warned).toContain('notifier.scheduled_sends_off');
      expect(log.started[0]).toMatchObject({ scheduledSends: false });
      await worker.close(10);
    }
  });

  it('jobs that started are stopped when a later step of the start fails', async () => {
    const worker = startWorker({ ...config(true), scheduler: true, janitor: { heartbeatRunsRetentionMs: -1, companiesPerTick: 1 } }, { logger: logger(), runner: null });
    await expect(worker).rejects.toThrow();
    expect(h.state.calls).toEqual(expect.arrayContaining(JOBS.map((j) => `${j}.stop`)));
  });
});
