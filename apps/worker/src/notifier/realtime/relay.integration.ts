// The realtime path at the broker (T-287): an event written with writeRealtime in a tenant transaction reaches a queue bound to
// `dozor.realtime` the way every API instance binds its own (exclusive, server-named, `#`), with the routing key and the body the API
// ws relay parses (apps/api ws/relay.ts parseRelayMessage: `{kind:'event', event}`, strict, routing key `event.<org_id>`). A rolled back
// write never reaches it. Needs the slot database migrated with T-310 (outbox kind `realtime`) and the slot vhost.
import type { ConsumeMessage } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Broker } from '../../amqp/broker.ts';
import { assertRealtimeTopology, REALTIME_CHANNEL, REALTIME_EXCHANGE } from '../../amqp/topology.ts';
import { AMQP_URL, type App, appDatabase, createCompany, type System, systemDatabase, withAmqp } from '../../integration/support.ts';
import { silentLogger } from '../../logger.ts';
import { RealtimeRelay, realtimePublisher } from './relay.ts';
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

const AGENT = '01890000-0000-7000-8000-0000000000ab';

describe('realtime relay at the broker', () => {
  it('a committed event reaches an API-style queue as {kind:event, event} with routing key event.<org_id>; a rolled back one does not', async () => {
    // earlier pending realtime rows of the slot would be published first: remove them (dozor_system may delete realtime rows)
    await system.system(async ({ query }) => query("DELETE FROM outbox WHERE status = 'pending' AND kind = 'realtime'"));
    const c = await createCompany(app, 0);
    const at = new Date(Date.UTC(2026, 11, 9, 12, 0, 0)).toISOString();
    const committed = { type: 'agent.status', org_id: c.orgId, env_id: null, at, data: { agent_id: AGENT, status: 'offline' } } as const;
    const rolledBack = { ...committed, data: { agent_id: AGENT, status: 'online' } } as const;

    // as worker.ts builds it: the realtime exchange declared and published on the isolated realtime channel
    const b = new Broker({ url: AMQP_URL, logger: silentLogger, connectionName: 'worker-it-realtime', backoff: { initialMs: 50, maxMs: 500, factor: 2 }, isolated: { [REALTIME_CHANNEL]: assertRealtimeTopology } });
    await b.start();
    try {
      await withAmqp(async (model) => {
        const channel = await model.createChannel();
        // the API's binding (ws/relay.ts #declare)
        await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
        const queue = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
        await channel.bindQueue(queue.queue, REALTIME_EXCHANGE, '#');
        const received: ConsumeMessage[] = [];
        await channel.consume(queue.queue, (message) => {
          if (message !== null) received.push(message);
        }, { noAck: true });

        await app.tenant(c.orgId, async ({ query }) => writeRealtime(query, c.orgId, committed));
        await app
          .tenant(c.orgId, async ({ query }) => {
            await writeRealtime(query, c.orgId, rolledBack);
            throw new Error('roll back');
          })
          .catch(() => undefined);

        expect(b.connectedOn(REALTIME_CHANNEL)).toBe(true);
        const relay = new RealtimeRelay({ system, broker: realtimePublisher(b), logger: silentLogger });
        const report = await relay.tick();
        expect(report).toMatchObject({ published: 1, invalid: 0, publishFailed: false });
        const deadline = Date.now() + 5_000;
        while (received.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        expect(received).toHaveLength(1);
        const [message] = received;
        expect(message?.fields.routingKey).toBe(`event.${c.orgId}`);
        expect(message?.fields.exchange).toBe(REALTIME_EXCHANGE);
        expect(JSON.parse(String(message?.content))).toEqual({ kind: 'event', event: committed });
        // the published row is deleted (it never piles up): a second tick publishes nothing more
        expect((await relay.tick()).published).toBe(0);
        const rows = await app.tenant(c.orgId, async ({ query }) => query("SELECT status FROM outbox WHERE org_id = $1 AND kind = 'realtime'", [c.orgId]));
        expect(rows).toEqual([]);
      });
    } finally {
      await b.close();
    }
  });
});
