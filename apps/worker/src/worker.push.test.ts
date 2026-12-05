// The push channel in the composition of startWorker (T-304), every collaborator but the push code replaced: no database, broker or Redis.
// With credentials a push delivery reaches PushSender (the tenant scope of the fake database is entered); without any, the handler ends
// the delivery at once (cancelled push_off), so the consumer never logs notifier.no_sender once a minute for 60 minutes.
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
}));

vi.mock('./amqp/broker.ts', () => ({
  Broker: class {
    onConnect(): void {}
    start(): Promise<void> {
      return Promise.resolve();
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
    expect(h.calls).toEqual(['consumer.stop', 'broker.close', 'app.close']);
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

  it('the push handler is there whatever the other senders are (email and webhook off)', async () => {
    const worker = await startWorker(configWith({}), { logger: memoryLogger(), runner: null });
    expect(Object.keys(h.handlers ?? {}).sort()).toEqual(['push']);
    await worker.close(10);
  });
});
