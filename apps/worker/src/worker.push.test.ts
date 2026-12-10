// The push channel in the composition of startWorker (T-304), every collaborator but the push code replaced: no database, broker or Redis.
// With credentials a push delivery reaches PushSender (the tenant scope of the fake database is entered); without any, the handler ends
// the delivery at once (cancelled push_off), so the consumer never logs notifier.no_sender once a minute for 60 minutes.
import type { DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerConfig } from './config.ts';
import type { TakenRow } from './notifier/core/consumer.ts';
import { memoryLogger } from './notifier/core/fakes.test-support.ts';
import { pushConfigFromEnv } from './notifier/push/index.ts';
import { ec, rsa } from './notifier/push/keys.test-support.ts';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  tenants: [] as string[],
  handlers: null as Record<string, { handle(row: TakenRow, signal: AbortSignal): Promise<unknown> }> | null,
  /** T-306: the broker start fails (after createPushChannel, which runs before it). */
  failStart: false,
  /** T-355: the options the webhook sender was made with. */
  webhookOptions: [] as unknown[],
}));

vi.mock('./notifier/webhook/webhook.ts', () => ({
  WebhookSender: class {
    constructor(options: unknown) {
      h.webhookOptions.push(options);
    }
    handle(): Promise<never> {
      return Promise.reject(new Error('not used here'));
    }
  },
}));

vi.mock('./amqp/broker.ts', () => ({
  Broker: class {
    onConnect(): void {}
    start(): Promise<void> {
      h.calls.push('broker.start');
      return h.failStart ? Promise.reject(new Error('broker refused')) : Promise.resolve();
    }
    close(): Promise<void> {
      h.calls.push('broker.close');
      return Promise.resolve();
    }
  },
}));
vi.mock('./notifier/core/index.ts', () => ({
  startNotifier: (deps: { senders: typeof h.handlers }) => {
    h.handlers = deps.senders;
    return {
      stop: () => Promise.resolve(),
      relay: { stop: () => Promise.resolve() },
      consumer: {
        stop: () => {
          h.calls.push('consumer.stop');
          return Promise.resolve();
        },
      },
    };
  },
}));
vi.mock('@dozor/database/client', () => ({
  createAppDatabase: () => ({
    tenant: (orgId: string) => {
      h.tenants.push(orgId);
      return Promise.reject(new Error('reached the database scope'));
    },
    close: () => {
      h.calls.push('app.close');
      return Promise.resolve();
    },
  }),
  createSystemDatabase: () => ({ close: () => Promise.resolve() }),
}));

const { startWorker } = await import('./worker.ts');

const EC_PEM = ec.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const RSA_PEM = rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const APNS = { APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_BUNDLE_ID: 'dev.dozor.app', APNS_PRIVATE_KEY: EC_PEM };
const FCM = {
  FCM_SERVICE_ACCOUNT: JSON.stringify({
    type: 'service_account',
    project_id: 'dozor-test',
    private_key_id: '0123abcd',
    private_key: RSA_PEM,
    client_email: 'push@dozor-test.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
};

const configWith = (env: Record<string, string>): WorkerConfig =>
  ({
    appDatabase: {},
    systemDatabase: {},
    amqpUrl: 'amqp://localhost',
    redisUrl: 'redis://localhost',
    locations: [],
    scheduler: false,
    prefetch: 4,
    notifier: { email: null, webhook: null, push: pushConfigFromEnv(env) },
  }) as unknown as WorkerConfig;

const ORG = '0198a000-0000-7000-8000-000000000001';
const pushRow = (): TakenRow =>
  ({
    orgId: ORG,
    id: '12',
    kind: 'delivery',
    attempts: 0,
    maxAttempts: 8,
    createdAtMs: 0,
    dueAtMs: null,
    nowMs: 0,
    message: {
      kind: 'delivery',
      payload: {
        v: 1,
        source: 'delivery',
        parent: '11',
        key: 'k',
        channel: 'push',
        event: 'critical',
        subject: { type: 'incident', incidentId: '0198a000-0000-7000-8000-000000000002' },
        target: { type: 'contact', userId: '0198a000-0000-7000-8000-000000000003', contactId: '0198a000-0000-7000-8000-000000000004' },
        cancelOnAck: false,
      },
    },
  }) as unknown as TakenRow;

describe('startWorker: push (T-304)', () => {
  it('with credentials: handlers.push is the PushSender, it reaches the database scope of the company, the start line and notifierInfo say so, the channel closes with the worker', async () => {
    h.calls.length = 0;
    h.tenants.length = 0;
    const log = memoryLogger();
    const apnsTransport = { post: vi.fn(), close: vi.fn(() => Promise.resolve()) };
    const worker = await startWorker(configWith({ ...APNS, ...FCM }), { logger: log, runner: null, push: { apnsTransport } });
    const handler = h.handlers?.['push'];
    expect(handler).toBeDefined();
    await expect(handler?.handle(pushRow(), new AbortController().signal)).rejects.toThrow('reached the database scope');
    expect(h.tenants).toEqual([ORG]);
    expect(log.lines.find((line) => line.event === 'notifier.push')?.fields).toMatchObject({ apns: 'production', fcm: 'on' });
    expect(log.events()).not.toContain('notifier.push_off');
    expect(log.lines.find((line) => line.event === 'worker.started')?.fields).toMatchObject({ notifier: { email: false, webhook: false, push: true } });
    await worker.close(10);
    expect(apnsTransport.close).toHaveBeenCalledTimes(1);
    // after the consumer, before the broker and the database
    expect(h.calls).toEqual(['broker.start', 'consumer.stop', 'broker.close', 'app.close']);
  });

  it('a start that fails after the push channel was made closes the APNs transport exactly once, and throws the cause (T-306)', async () => {
    h.calls.length = 0;
    h.handlers = null;
    h.failStart = true;
    try {
      const log = memoryLogger();
      const apnsTransport = { post: vi.fn(), close: vi.fn(() => Promise.resolve()) };
      await expect(startWorker(configWith({ ...APNS, ...FCM }), { logger: log, runner: null, push: { apnsTransport } })).rejects.toThrow('broker refused');
      expect(h.handlers?.['push']).toBeDefined(); // the channel was made before the failing step
      expect(apnsTransport.close).toHaveBeenCalledTimes(1);
      // after the broker, before the database; a close of the push channel that fails would be logged, never thrown over the cause
      expect(h.calls).toEqual(['broker.start', 'broker.close', 'app.close']);
      expect(log.events()).not.toContain('worker.push_close_failed');
      expect(log.events()).not.toContain('worker.started');
    } finally {
      h.failStart = false;
    }
  });

  it('a failed start whose APNs close fails too: logged once, the cause of the start is what is thrown', async () => {
    h.failStart = true;
    try {
      const log = memoryLogger();
      const apnsTransport = { post: vi.fn(), close: vi.fn(() => Promise.reject(new Error('session gone'))) };
      await expect(startWorker(configWith(APNS), { logger: log, runner: null, push: { apnsTransport } })).rejects.toThrow('broker refused');
      expect(apnsTransport.close).toHaveBeenCalledTimes(1);
      expect(log.events().filter((event) => event === 'worker.push_close_failed')).toHaveLength(1);
    } finally {
      h.failStart = false;
    }
  });

  it('one provider is enough', async () => {
    const worker = await startWorker(configWith(FCM), { logger: memoryLogger(), runner: null });
    expect(h.handlers?.['push']).toBeDefined();
    await worker.close(10);
  });

  it('without credentials: push_off is logged and the push delivery ends at once (cancelled), the database is not touched', async () => {
    h.tenants.length = 0;
    const log = memoryLogger();
    const worker = await startWorker(configWith({}), { logger: log, runner: null });
    try {
      expect(log.lines.find((line) => line.event === 'notifier.push_off')).toMatchObject({ level: 'warn' });
      expect(log.lines.find((line) => line.event === 'worker.started')?.fields).toMatchObject({ notifier: { push: false } });
      const outcome = await h.handlers?.['push']?.handle(pushRow(), new AbortController().signal);
      // cancelled, not deferred: no_sender (a retry every minute until the expiry) never happens
      expect(outcome).toEqual({ kind: 'cancelled', reason: 'push_off' });
      expect(h.tenants).toEqual([]);
    } finally {
      await worker.close(10);
    }
  });

  it('without credentials: the cancellations are counted in a rate-limited warning, not only one info line each (T-306)', async () => {
    const log = memoryLogger();
    const worker = await startWorker(configWith({}), { logger: log, runner: null, pushOffWarnEveryMs: 3_600_000 });
    try {
      const handler = h.handlers?.['push'];
      for (let i = 0; i < 3; i += 1) await expect(handler?.handle(pushRow(), new AbortController().signal)).resolves.toEqual({ kind: 'cancelled', reason: 'push_off' });
      const warned = log.lines.filter((line) => line.event === 'notifier.push_off_cancelled');
      // the first one at once; the next two wait for the interval (an hour here)
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatchObject({ level: 'warn', fields: { cancelled: 1, total: 1 } });
    } finally {
      await worker.close(10);
    }
  });

  it('the push handler is there whatever the other senders are (email and webhook off)', async () => {
    const worker = await startWorker(configWith({}), { logger: memoryLogger(), runner: null });
    expect(Object.keys(h.handlers ?? {}).sort()).toEqual(['push']);
    await worker.close(10);
  });
});

describe('startWorker: webhook deliveries resolve through the public resolvers (T-355)', () => {
  it('the webhook sender gets webhookDnsOf: a name without a server goes to CLOUD_PROBE_RESOLVERS over deps.webhookDns', async () => {
    h.webhookOptions.length = 0;
    h.failStart = false;
    const asked: DnsQuery[] = [];
    const webhookDns: DnsTransport = {
      query: (query) => {
        asked.push(query);
        return Promise.resolve(['93.184.215.14']);
      },
    };
    const config = {
      ...configWith({}),
      notifier: {
        email: null,
        webhook: { schemes: ['https:'], policy: { addresses: { kind: 'public_only' }, denyCidrs: [], ports: 'any' }, keyring: {} },
        push: pushConfigFromEnv({}),
      },
      cloudProbe: { denyCidrs: [], resolvers: [{ address: '9.9.9.9', port: 53 }] },
    } as unknown as WorkerConfig;
    const worker = await startWorker(config, { logger: memoryLogger(), runner: null, webhookDns });
    expect(h.webhookOptions).toHaveLength(1);
    const options = h.webhookOptions[0] as { http: { dns: DnsTransport } };
    await expect(
      options.http.dns.query({ name: 'hooks.example.com', type: 'A', server: null, timeoutMs: 1_000, signal: new AbortController().signal }),
    ).resolves.toEqual(['93.184.215.14']);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.server).not.toBeNull();
    expect(asked[0]?.server).toEqual({ address: '9.9.9.9', port: 53 });
    await worker.close(10);
  });
});
