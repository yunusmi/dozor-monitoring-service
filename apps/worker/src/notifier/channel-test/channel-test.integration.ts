// The push of a channel test (T-333) against the database of the slot (DOZOR_IT_SLOT): the row the API writes (as dozor_app, the
// statement of apps/api/src/modules/alerting/channel-test.ts queuePushTest) is claimed by the real relay, taken by two consumers that each
// get every claim twice, and sent by the real push sender to the devices of the person who asked, read through the member policy. The
// providers are fakes (nothing leaves the machine), the broker is a list. What is checked again at send time: the membership and the channel.
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { DeliveryConsumer, type MessageHandler } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { OutboxRelay } from '../core/relay.ts';
import type { ApnsMessage, FcmMessage } from '../push/payload.ts';
import { PushSender } from '../push/sender.ts';
import { CHANNEL_TEST_TEXTS } from './push.ts';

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

beforeEach(async () => {
  // Rows of earlier tests and runs in this slot are final: the relay of a test sees only its own.
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
});

interface Member {
  readonly userId: string;
  readonly email: string;
  readonly iosToken: string;
  readonly androidToken: string;
}

async function member(c: Company, locale: 'ru' | 'en'): Promise<Member> {
  const userId = uuidv7();
  const email = `${userId}@example.invalid`;
  const iosToken = `${userId.replaceAll('-', '')}${'ab'.repeat(16)}`;
  const androidToken = `fcm_${userId}_${'z'.repeat(100)}`;
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, email_verified_at, locale, timezone) VALUES ($1, $2, now(), $3, 'Europe/Moscow')", [userId, email, locale]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'admin', 'all', '{}')", [c.orgId, userId]);
    await query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true), ($1, $4, 'android', $5, false)", [
      userId,
      uuidv7(),
      iosToken,
      uuidv7(),
      androidToken,
    ]);
  });
  return { userId, email, iosToken, androidToken };
}

async function pushChannel(c: Company): Promise<string> {
  const id = uuidv7();
  await app.tenant(c.orgId, async ({ query }) =>
    query("INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, 'push', 'Phones', '{}'::jsonb, true)", [c.orgId, id]),
  );
  return id;
}

/** As the API writes it (queuePushTest): kind notify, the payload of pushTestPayload, 3 attempts; returns the outbox id. */
async function writeTest(c: Company, payload: Record<string, unknown>): Promise<string> {
  return app.tenant(c.orgId, async ({ query }) => {
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [c.orgId]);
    const [row] = await query("INSERT INTO outbox (org_id, kind, payload, max_attempts) VALUES ($1, 'notify', $2::jsonb, 3) RETURNING id", [c.orgId, JSON.stringify(payload)]);
    return String(row?.['id']);
  });
}

const testPayload = (channelId: string, userId: string) => ({ v: 1, source: 'channel_test', channel: 'push', channelId, userId });

function instances() {
  const apns: { token: string; message: ApnsMessage }[] = [];
  const fcm: { token: string; message: FcmMessage }[] = [];
  const logger = memoryLogger();
  const push = new PushSender({
    app,
    logger,
    apns: {
      send: (token, message) => {
        apns.push({ token, message });
        return Promise.resolve({ kind: 'sent' });
      },
    },
    fcm: {
      send: (token, message) => {
        fcm.push({ token, message });
        return Promise.resolve({ kind: 'sent' });
      },
    },
  });
  const fanned: string[] = [];
  const fanout: MessageHandler = {
    handle: (row) => {
      fanned.push(row.id);
      return Promise.resolve({ kind: 'failed', reason: 'not_a_fanout' });
    },
  };
  const consumer = () => new DeliveryConsumer({ system, broker: { onConnect: () => undefined }, logger, handlers: { fanout, channels: { push } } });
  const consumers = [consumer(), consumer()];
  const bodies: Buffer[] = [];
  const relay = new OutboxRelay({
    system,
    logger,
    broker: {
      connected: true,
      publish: (messages) => {
        for (const message of messages) bodies.push(message.body);
        return Promise.resolve();
      },
    },
  });
  async function pass(): Promise<void> {
    await relay.tick();
    const batch = bodies.splice(0);
    await Promise.all(batch.flatMap((body) => consumers.flatMap((one) => [one.process(body), one.process(body)])));
  }
  return { apns, fcm, logger, fanned, pass };
}

const statusOf = async (c: Company, id: string): Promise<unknown> => {
  const [row] = await app.tenant(c.orgId, async ({ query }) => query('SELECT status FROM outbox WHERE org_id = $1 AND id = $2', [c.orgId, id]));
  return row?.['status'];
};

describe('the push of a channel test through the outbox', () => {
  it('goes once to each phone of the person who asked, never to another member; no action token; nothing personal logged', async () => {
    const c = await createCompany(app, 0);
    const asker = await member(c, 'en');
    const other = await member(c, 'ru');
    const channelId = await pushChannel(c);
    const id = await writeTest(c, testPayload(channelId, asker.userId));
    const run = instances();
    await run.pass();

    expect(run.apns.map((s) => s.token)).toEqual([asker.iosToken]);
    expect(run.fcm.map((s) => s.token)).toEqual([asker.androidToken]);
    expect(run.apns[0]?.message.payload['aps']).toMatchObject({ alert: { title: CHANNEL_TEST_TEXTS.en.title, body: CHANNEL_TEST_TEXTS.en.body } });
    expect(run.fcm[0]?.message.data).toMatchObject({ recipient: asker.userId, event: 'channel_test' });
    expect(run.fcm[0]?.message.data).not.toHaveProperty('action_token');
    expect(run.fanned).toEqual([]);
    expect(await statusOf(c, id)).toBe('sent');
    const tokens = await app.tenant(c.orgId, async ({ query }) => query('SELECT id FROM ack_tokens WHERE org_id = $1', [c.orgId]));
    expect(tokens).toEqual([]);

    const logged = JSON.stringify(run.logger.lines);
    for (const value of [asker.iosToken, asker.androidToken, asker.email, other.iosToken, other.email, CHANNEL_TEST_TEXTS.en.body]) expect(logged).not.toContain(value);
  });

  it('a person who left the company after asking gets nothing: the row expires unsent', async () => {
    const c = await createCompany(app, 0);
    const asker = await member(c, 'ru');
    const channelId = await pushChannel(c);
    const id = await writeTest(c, testPayload(channelId, asker.userId));
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, asker.userId]));
    const run = instances();
    await run.pass();
    expect(run.apns.length + run.fcm.length).toBe(0);
    expect(await statusOf(c, id)).toBe('expired');
    expect(run.logger.lines.find((l) => l.event === 'notifier.cancelled')?.fields).toMatchObject({ reason: 'recipient_gone' });
  });

  it('a channel deleted meanwhile, or a person of another company, gets nothing', async () => {
    const c = await createCompany(app, 0);
    const asker = await member(c, 'ru');
    const channelId = await pushChannel(c);
    const deleted = await writeTest(c, testPayload(channelId, asker.userId));
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM notification_channels WHERE org_id = $1 AND id = $2', [c.orgId, channelId]));
    // a row of company B naming a member of A and a channel of B: the member is not B's
    const b = await createCompany(app, 0);
    const channelB = await pushChannel(b);
    const foreign = await writeTest(b, testPayload(channelB, asker.userId));
    const run = instances();
    await run.pass();
    expect(run.apns.length + run.fcm.length).toBe(0);
    expect(await statusOf(c, deleted)).toBe('expired');
    expect(await statusOf(b, foreign)).toBe('expired');
    const reasons = run.logger.lines.filter((l) => l.event === 'notifier.cancelled').map((l) => l.fields['reason']);
    expect(reasons.sort()).toEqual(['channel_gone', 'recipient_gone']);
  });

  it('a row with anything beyond the ids (an address) fails at once, unread and unsent', async () => {
    const c = await createCompany(app, 0);
    const asker = await member(c, 'ru');
    const channelId = await pushChannel(c);
    const id = await writeTest(c, { ...testPayload(channelId, asker.userId), address: asker.email });
    const run = instances();
    await run.pass();
    expect(run.apns.length + run.fcm.length).toBe(0);
    expect(await statusOf(c, id)).toBe('failed');
    expect(JSON.stringify(run.logger.lines)).not.toContain(asker.email);
  });
});
