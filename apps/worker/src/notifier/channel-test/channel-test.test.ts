// The push of a channel test (T-333): the payload the API writes, and what the sender reads at send time.
import { FcmDataMessage } from '@dozor/contracts/push';
import { describe, expect, it } from 'vitest';
import type { DeliveryOutcome, TakenRow } from '../core/consumer.ts';
import { fakeQuery } from '../core/fakes.test-support.ts';
import { MessageRouter } from '../core/index.ts';
import { personMessage } from '../oncall/planner.ts';
import { apnsMessage, fcmMessage } from '../push/payload.ts';
import { readChannelTest } from './payload.ts';
import { CHANNEL_TEST_TEXTS, CHANNEL_TEST_TTL_MS, type ChannelTestDevices, channelTestContent, prepareChannelTestPush } from './push.ts';

const ORG = '0190a5b2-0000-7000-8000-00000000000a';
const CHANNEL = '0190a5b2-0000-7000-8000-00000000000c';
const USER = '0190a5b2-0000-7000-8000-00000000000e';
const NOW = Date.UTC(2026, 11, 14, 12, 0);
const test = { v: 1, source: 'channel_test', channel: 'push', channelId: CHANNEL, userId: USER } as const;

describe('readChannelTest', () => {
  it('reads exactly the payload of the API in a row of kind notify', () => {
    expect(readChannelTest('notify', test)).toEqual({ kind: 'channel_test', payload: test });
  });

  it('fails closed: another kind, an extra key (an address, a token), another channel, a missing or upper-case id, another version', () => {
    expect(readChannelTest('webhook', test)).toBeNull();
    expect(readChannelTest('invite_email', test)).toBeNull();
    expect(readChannelTest('notify', { ...test, address: 'a@example.com' })).toBeNull();
    expect(readChannelTest('notify', { ...test, channel: 'email' })).toBeNull();
    expect(readChannelTest('notify', { ...test, channel: 'telegram' })).toBeNull();
    expect(readChannelTest('notify', { ...test, userId: undefined })).toBeNull();
    expect(readChannelTest('notify', { ...test, userId: USER.toUpperCase() })).toBeNull();
    expect(readChannelTest('notify', { ...test, v: 2 })).toBeNull();
    expect(readChannelTest('notify', { ...test, source: 'delivery' })).toBeNull();
    expect(readChannelTest('notify', null)).toBeNull();
    expect(readChannelTest('notify', 'channel_test')).toBeNull();
  });
});

interface Device {
  readonly id: string;
  readonly platform: 'ios' | 'android';
}

function world(o: { channelType?: string | null; member?: boolean; locale?: string; devices?: readonly Device[] } = {}) {
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql.includes('FROM notification_channels')) {
        expect(values).toEqual([ORG, CHANNEL]);
        const type = o.channelType === undefined ? 'push' : o.channelType;
        return type === null ? [] : [{ type }];
      }
      if (sql.includes('FROM memberships')) {
        expect(values).toEqual([ORG, USER]);
        return o.member === false ? [] : [{ locale: o.locale ?? 'ru' }];
      }
      return undefined;
    },
  );
  const asked: string[] = [];
  const devices: ChannelTestDevices<Device> = {
    load: (_q, userId) => {
      asked.push(userId);
      return Promise.resolve(o.devices ?? [{ id: 'd1', platform: 'ios' }]);
    },
    reachable: (device) => device.platform === 'ios',
  };
  return { query, statements, devices, asked };
}

describe('prepareChannelTestPush', () => {
  it('sends to the devices of the person who asked, and to nobody else; no token, no incident; expires after the TTL', async () => {
    const w = world({ devices: [{ id: 'd1', platform: 'ios' }, { id: 'd2', platform: 'android' }] });
    const prepared = await prepareChannelTestPush(w.query, ORG, test, w.devices);
    expect(w.asked).toEqual([USER]);
    expect(prepared).toEqual({
      status: 'send',
      userId: USER,
      // the android device has no provider on this instance
      devices: [{ id: 'd1', platform: 'ios' }],
      content: channelTestContent(USER, 'ru'),
      expiresAtMs: NOW + CHANNEL_TEST_TTL_MS,
      nowMs: NOW,
      problems: [],
    });
    if (prepared.status !== 'send') throw new Error('not sent');
    expect(prepared.content.actionToken).toBeNull();
    expect(prepared.content.incident).toBeNull();
    expect(prepared.content.recipient).toBe(USER);
    // every statement is bound to the company
    expect(w.statements.filter((s) => s.sql !== 'SELECT now() AS now').every((s) => s.values[0] === ORG)).toBe(true);
  });

  it('a channel deleted or no longer a push channel is cancelled before any device is read', async () => {
    for (const channelType of [null, 'email', 'telegram', 'webhook']) {
      const w = world({ channelType });
      expect(await prepareChannelTestPush(w.query, ORG, test, w.devices)).toEqual({ status: 'cancel', reason: 'channel_gone' });
      expect(w.asked).toEqual([]);
    }
  });

  it('a person who left the company meanwhile gets nothing', async () => {
    const w = world({ member: false });
    expect(await prepareChannelTestPush(w.query, ORG, test, w.devices)).toEqual({ status: 'cancel', reason: 'recipient_gone' });
    expect(w.asked).toEqual([]);
  });

  it('no device: cancelled; devices only of a provider this instance lacks: retried (another instance may have it)', async () => {
    const none = world({ devices: [] });
    expect(await prepareChannelTestPush(none.query, ORG, test, none.devices)).toEqual({ status: 'cancel', reason: 'no_device' });
    const android = world({ devices: [{ id: 'd2', platform: 'android' }] });
    expect(await prepareChannelTestPush(android.query, ORG, test, android.devices)).toEqual({ status: 'retry', reason: 'push.no_provider_for_devices' });
  });

  it('the language of the person: exactly en is English, anything else Russian', async () => {
    for (const [locale, texts] of [
      ['en', CHANNEL_TEST_TEXTS.en],
      ['ru', CHANNEL_TEST_TEXTS.ru],
      ['EN', CHANNEL_TEST_TEXTS.ru],
      ['de', CHANNEL_TEST_TEXTS.ru],
    ] as const) {
      const w = world({ locale });
      const prepared = await prepareChannelTestPush(w.query, ORG, test, w.devices);
      expect(prepared).toMatchObject({ status: 'send', content: { alertTitle: texts.title, alertBody: texts.body } });
    }
  });
});

describe('the content of a test push', () => {
  it('is a valid FCM data message and an APNs alert without category or actions', () => {
    const content = channelTestContent(USER, 'en');
    expect(FcmDataMessage.safeParse(fcmMessage(content)).success).toBe(true);
    const apns = JSON.stringify(apnsMessage(content, true));
    expect(apns).not.toContain('category');
    expect(apns).not.toContain('critical');
    expect(apns).toContain(CHANNEL_TEST_TEXTS.en.body);
  });
});

describe('routing of a channel test row', () => {
  it('is never fanned out or planned: the consumer hands it to the push sender (consumer.test.ts)', async () => {
    const handled: string[] = [];
    const handler = (name: string) => ({
      handle: (): Promise<DeliveryOutcome> => {
        handled.push(name);
        return Promise.resolve({ kind: 'sent' });
      },
    });
    const router = new MessageRouter({ fanout: handler('fanout'), planner: handler('planner') });
    const message = readChannelTest('notify', test);
    if (message === null) throw new Error('unreadable');
    const row: TakenRow = { orgId: ORG, id: '1', kind: 'notify', message, attempts: 0, maxAttempts: 3, createdAtMs: NOW, dueAtMs: null, nowMs: NOW };
    expect(await router.handle(row, new AbortController().signal)).toEqual({ kind: 'failed', reason: 'not_a_fanout' });
    expect(handled).toEqual([]);
    expect(personMessage(message)).toBeNull();
  });
});
