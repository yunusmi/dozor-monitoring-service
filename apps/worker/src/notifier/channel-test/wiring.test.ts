// The wiring of a channel test row (T-333) into the notifier: core/payload.ts reads it, the consumer gives it to the push sender (never to
// the fan-out, and waits when there is none), and the push sender sends it to the devices of the person who asked only.
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { DeliveryConsumer, type DeliveryOutcome, type MessageHandler, type TakenRow } from '../core/consumer.ts';
import { fakeQuery, fakeSystem, memoryLogger } from '../core/fakes.test-support.ts';
import { NO_SENDER_WAIT_MS } from '../core/params.ts';
import { readMessage } from '../core/payload.ts';
import { encodeClaim } from '../core/topology.ts';
import type { ApnsMessage, FcmMessage } from '../push/payload.ts';
import type { ProviderResult } from '../push/provider.ts';
import { PushSender, type PushTenantRunner } from '../push/sender.ts';
import { CHANNEL_TEST_TTL_MS } from './push.ts';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const ORG = '0190a5b2-0000-7000-8000-00000000000a';
const USER = '0190a5b2-0000-7000-8000-00000000000b';
const CHANNEL = '0190a5b2-0000-7000-8000-000000000201';
const IOS = '0190a5b2-0000-7000-8000-000000000101';
const ANDROID = '0190a5b2-0000-7000-8000-000000000102';
const IOS_TOKEN = 'ab'.repeat(32);
const ANDROID_TOKEN = `fcm_${'z'.repeat(150)}`;
const test = { v: 1, source: 'channel_test', channel: 'push', channelId: CHANNEL, userId: USER } as const;
const signal = (): AbortSignal => new AbortController().signal;

describe('core/payload.ts readMessage', () => {
  it('reads a channel test from a notify row only, exactly as the API writes it', () => {
    expect(readMessage('notify', test)).toEqual({ kind: 'channel_test', payload: test });
    expect(readMessage('webhook', test)).toBeNull();
    expect(readMessage('status_email', test)).toBeNull();
    expect(readMessage('notify', { ...test, channel: 'email' })).toBeNull();
    expect(readMessage('notify', { ...test, to: 'a@example.com' })).toBeNull();
  });
});

describe('the consumer', () => {
  const claim = { v: 1 as const, orgId: ORG, id: '17', claimedAt: NOW - 500, leaseUntil: NOW + 59_500 };

  function setup(push: MessageHandler | null) {
    const writes: (readonly unknown[])[] = [];
    const { query } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('RETURNING kind, payload')) return [{ kind: 'notify', payload: test, attempts: 0, max_attempts: 3, created_at: new Date(NOW - 1000), due_at: null }];
        if (sql.includes('RETURNING 1 AS written')) {
          writes.push(values);
          return [{ written: 1 }];
        }
        return undefined;
      },
    );
    const fanned: string[] = [];
    const fanout: MessageHandler = {
      handle: (row) => {
        fanned.push(row.id);
        return Promise.resolve({ kind: 'failed', reason: 'not_a_fanout' });
      },
    };
    const logger = memoryLogger();
    const consumer = new DeliveryConsumer({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      handlers: { fanout, channels: push === null ? {} : { push } },
      logger,
    });
    return { consumer, writes, fanned, logger };
  }
  const state = (values: readonly unknown[] | undefined) => ({ status: values?.[2], attempts: values?.[3], nextRetryAt: values?.[4] });

  it('gives a channel test to the push sender, never to the fan-out', async () => {
    const pushed: string[] = [];
    const t = setup({
      handle: (row) => {
        pushed.push(row.message.kind);
        return Promise.resolve<DeliveryOutcome>({ kind: 'sent' });
      },
    });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(pushed).toEqual(['channel_test']);
    expect(t.fanned).toEqual([]);
    expect(state(t.writes[0])).toEqual({ status: 'sent', attempts: 1, nextRetryAt: null });
  });

  it('without a push sender here the row waits for another instance, no attempt counted', async () => {
    const t = setup(null);
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(t.fanned).toEqual([]);
    expect(state(t.writes[0])).toEqual({ status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(t.logger.lines.find((l) => l.event === 'notifier.no_sender')?.fields).toMatchObject({ kind: 'channel_test', channel: 'push' });
  });
});

describe('PushSender with a channel test', () => {
  const row = (): TakenRow => ({
    orgId: ORG,
    id: '42',
    kind: 'notify',
    message: { kind: 'channel_test', payload: test },
    attempts: 0,
    maxAttempts: 3,
    createdAtMs: NOW,
    dueAtMs: null,
    nowMs: NOW,
  });
  const BOTH: readonly Row[] = [
    { id: IOS, platform: 'ios', push_token: IOS_TOKEN, critical_allowed: true },
    { id: ANDROID, platform: 'android', push_token: ANDROID_TOKEN, critical_allowed: false },
  ];

  function world(o: { channel?: boolean; member?: boolean; devices?: readonly Row[] } = {}) {
    const asked: unknown[] = [];
    const { query, statements } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('FROM notification_channels')) return o.channel === false ? [] : [{ type: 'push' }];
        if (sql.includes('FROM memberships m JOIN users u')) return o.member === false ? [] : [{ locale: 'en' }];
        if (sql.includes('FROM devices') && sql.startsWith('SELECT')) {
          asked.push(values[0]);
          return [...(o.devices ?? BOTH)];
        }
        if (sql.startsWith('DELETE FROM devices')) return [{ id: IOS }];
        return undefined;
      },
    );
    const app: PushTenantRunner = { tenant: (_orgId, _options, fn) => fn({ query }) };
    return { app, statements, asked };
  }

  function providers(apnsResult: ProviderResult = { kind: 'sent' }) {
    const apns: { token: string; message: ApnsMessage; options: unknown }[] = [];
    const fcm: { token: string; message: FcmMessage; options: unknown }[] = [];
    return {
      apns,
      fcm,
      clients: {
        apns: {
          send: (token: string, message: ApnsMessage, options: unknown) => {
            apns.push({ token, message, options });
            return Promise.resolve(apnsResult);
          },
        },
        fcm: {
          send: (token: string, message: FcmMessage, options: unknown) => {
            fcm.push({ token, message, options });
            return Promise.resolve<ProviderResult>({ kind: 'sent' });
          },
        },
      },
    };
  }

  it('goes to every device of the person who asked, without an action token or an incident, expiring after the TTL', async () => {
    const w = world();
    const p = providers();
    const logger = memoryLogger();
    expect(await new PushSender({ app: w.app, logger, ...p.clients }).handle(row(), signal())).toEqual({ kind: 'sent' });
    expect(w.asked).toEqual([USER]);
    expect(p.apns.map((c) => c.token)).toEqual([IOS_TOKEN]);
    expect(p.fcm.map((c) => c.token)).toEqual([ANDROID_TOKEN]);
    expect(p.apns[0]?.options).toEqual({ expiresAtMs: NOW + CHANNEL_TEST_TTL_MS, collapseId: null });
    expect(p.fcm[0]?.options).toEqual({ ttlMs: CHANNEL_TEST_TTL_MS, collapseKey: null });
    expect(p.apns[0]?.message.level).toBe('active');
    expect(p.apns[0]?.message.payload['aps']).toMatchObject({ alert: { title: 'Dozor: test' } });
    expect(p.apns[0]?.message.payload).not.toHaveProperty('dozor.action_token');
    expect(p.fcm[0]?.message.data).not.toHaveProperty('action_token');
    expect(p.fcm[0]?.message.data['recipient']).toBe(USER);
    expect(w.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(false);
    expect(logger.lines).toEqual([]);
  });

  it('a channel gone, a person who left, no device: cancelled and nothing sent', async () => {
    for (const [o, reason] of [
      [{ channel: false }, 'channel_gone'],
      [{ member: false }, 'recipient_gone'],
      [{ devices: [] }, 'no_device'],
    ] as const) {
      const p = providers();
      const w = world(o);
      expect(await new PushSender({ app: w.app, logger: memoryLogger(), ...p.clients }).handle(row(), signal())).toEqual({ kind: 'cancelled', reason });
      expect(p.apns.length + p.fcm.length).toBe(0);
    }
  });

  it('an invalid device is removed as for a page, its token never logged', async () => {
    const p = providers({ kind: 'device_invalid', reason: 'apns.Unregistered' });
    const w = world({ devices: [{ id: IOS, platform: 'ios', push_token: IOS_TOKEN, critical_allowed: true }] });
    const logger = memoryLogger();
    expect(await new PushSender({ app: w.app, logger, ...p.clients }).handle(row(), signal())).toMatchObject({ kind: 'failed' });
    expect(w.statements.some((s) => s.sql.startsWith('DELETE FROM devices'))).toBe(true);
    expect(JSON.stringify(logger.lines)).not.toContain(IOS_TOKEN);
  });

  it('this instance without the provider of every device: retried for another instance', async () => {
    const w = world({ devices: [{ id: ANDROID, platform: 'android', push_token: ANDROID_TOKEN, critical_allowed: false }] });
    const p = providers();
    expect(await new PushSender({ app: w.app, logger: memoryLogger(), apns: p.clients.apns, fcm: null }).handle(row(), signal())).toEqual({
      kind: 'retry',
      reason: 'push.no_provider_for_devices',
    });
  });
});
