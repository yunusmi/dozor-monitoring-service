// The realtime relay as startWorker wires it (T-287): every instance runs exactly one, whatever WORKER_NOTIFIER says. With the notifier
// off the realtime rows of the instance are still drained to `dozor.realtime`; with it on, the notify relay runs no second one
// (the OutboxRelay of startNotifier polls notify rows only). Needs the slot database migrated with T-310 and the slot vhost.
import type { ConsumeMessage } from 'amqplib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Broker, type OutgoingMessage } from '../../amqp/broker.ts';
import { REALTIME_CHANNEL, REALTIME_EXCHANGE } from '../../amqp/topology.ts';
import { loadConfig } from '../../config.ts';
import { AMQP_URL, type App, appDatabase, createCompany, DATABASE, REDIS_URL, type System, systemDatabase, withAmqp } from '../../integration/support.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { startWorker } from '../../worker.ts';
import { RealtimeRelay } from './relay.ts';
import { writeRealtime } from './write.ts';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const env = (over: Record<string, string>) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  WORKER_SCHEDULER: 'off',
  ...over,
});

/** Spies on both publish paths of the broker (calling through): which channel carried the realtime messages. */
function publishSpies() {
  const isolated = vi.spyOn(Broker.prototype, 'publishOn');
  const main = vi.spyOn(Broker.prototype, 'publish');
  const realtimeOn = (calls: readonly (readonly unknown[])[], messagesAt: number, routingKey?: string): number =>
    calls
      .flatMap((call) => call[messagesAt] as readonly OutgoingMessage[])
      .filter((m) => m.exchange === REALTIME_EXCHANGE && (routingKey === undefined || m.routingKey === routingKey)).length;
  return {
    /** The realtime messages of the company `orgId` on the isolated channel (rows of other files may be published beside them). */
    isolated: (orgId: string) => realtimeOn(isolated.mock.calls.filter((call) => call[0] === REALTIME_CHANNEL), 1, `event.${orgId}`),
    /** Every realtime message on the main publisher: there must be none, of any company. */
    main: () => realtimeOn(main.mock.calls, 0),
  };
}

/** Earlier pending realtime rows of the slot are removed before a worker starts (dozor_system may delete realtime rows). */
async function noPendingRealtime(): Promise<void> {
  await system.system(async ({ query }) => query("DELETE FROM outbox WHERE status = 'pending' AND kind = 'realtime'"));
}

const AGENT = '01890000-0000-7000-8000-0000000000cd';

/** Writes one committed realtime event and waits until an API-style queue (exclusive, bound to `#`) receives it. */
async function drained(): Promise<{ readonly received: ConsumeMessage[]; readonly orgId: string }> {
  const c = await createCompany(app, 0);
  const event = { type: 'agent.status', org_id: c.orgId, env_id: null, at: new Date().toISOString(), data: { agent_id: AGENT, status: 'offline' } } as const;
  const received: ConsumeMessage[] = [];
  await withAmqp(async (model) => {
    const channel = await model.createChannel();
    await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
    const queue = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
    await channel.bindQueue(queue.queue, REALTIME_EXCHANGE, `event.${c.orgId}`);
    await channel.consume(queue.queue, (message) => {
      if (message !== null) received.push(message);
    }, { noAck: true });
    await app.tenant(c.orgId, async ({ query }) => writeRealtime(query, c.orgId, event));
    const deadline = Date.now() + 10_000;
    while (received.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // a copy published by a second relay would arrive within a few of its ticks
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  const rows = await app.tenant(c.orgId, async ({ query }) => query("SELECT id FROM outbox WHERE org_id = $1 AND kind = 'realtime'", [c.orgId]));
  expect(rows).toEqual([]);
  return { received, orgId: c.orgId };
}

describe('realtime relay wiring (T-287)', () => {
  it('an instance with WORKER_NOTIFIER=off still drains its realtime rows, on the isolated realtime channel', async () => {
    const started = vi.spyOn(RealtimeRelay.prototype, 'start');
    const stopped = vi.spyOn(RealtimeRelay.prototype, 'stop');
    const published = publishSpies();
    await noPendingRealtime();
    const worker = await startWorker(loadConfig(env({ WORKER_NOTIFIER: 'off' })), { logger: memoryLogger(), runner: null, realtimeTickMs: 50 });
    try {
      expect(worker.notifier).toBeNull();
      expect(worker.realtime).toBeInstanceOf(RealtimeRelay);
      expect(worker.broker.connectedOn('realtime')).toBe(true);
      const { received, orgId } = await drained();
      expect(received).toHaveLength(1);
      expect(received[0]?.fields.routingKey).toBe(`event.${orgId}`);
      expect(started).toHaveBeenCalledTimes(1);
      // through the isolated realtime channel, never the main publisher
      expect(published.isolated(orgId)).toBe(1);
      expect(published.main()).toBe(0);
    } finally {
      await worker.close(0);
    }
    expect(stopped).toHaveBeenCalled();
  });

  it('with WORKER_NOTIFIER=on there is one realtime relay, not a second one beside the notify relay', async () => {
    const started = vi.spyOn(RealtimeRelay.prototype, 'start');
    const published = publishSpies();
    await noPendingRealtime();
    const worker = await startWorker(loadConfig(env({ WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' })), {
      logger: memoryLogger(),
      runner: null,
      relayTickMs: 50,
      realtimeTickMs: 50,
    });
    try {
      expect(worker.notifier?.relay).not.toBeNull();
      expect(started).toHaveBeenCalledTimes(1);
      const { received, orgId } = await drained();
      expect(received).toHaveLength(1);
      // published once, on the isolated channel: the notify relay publishes no realtime row on the main channel
      expect(published.isolated(orgId)).toBe(1);
      expect(published.main()).toBe(0);
    } finally {
      await worker.close(0);
    }
  });
});
