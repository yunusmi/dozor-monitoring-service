import { createHash } from 'node:crypto';
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { fakeQuery, memoryLogger } from '../core/fakes.test-support.ts';
import { type Delivery, type Notice, oncallSwapPayload } from '../core/payload.ts';
import { sloBurnPayload } from '../digest/payload.ts';
import type { ApnsMessage, FcmMessage } from './payload.ts';
import type { ProviderResult } from './provider.ts';
import { ACK_TOKEN_TTL_MS, combine, pushTexts, PushSender, type PushTenantRunner } from './sender.ts';

const ORG = '0190a5b2-0000-7000-8000-00000000000a';
const USER = '0190a5b2-0000-7000-8000-00000000000b';
const CONTACT = '0190a5b2-0000-7000-8000-00000000000c';
const INCIDENT = '0190a5b2-0000-7000-8000-00000000000d';
const ENV = '0190a5b2-0000-7000-8000-00000000000e';
const IOS = '0190a5b2-0000-7000-8000-000000000101';
const ANDROID = '0190a5b2-0000-7000-8000-000000000102';
const IOS_TOKEN = 'ab'.repeat(32);
const ANDROID_TOKEN = `fcm_${'z'.repeat(150)}`;
const ACTION_TOKEN = `dz_ack_${'Q'.repeat(49)}`;
const NOW = Date.UTC(2026, 11, 5, 3, 0);
const FROM = '0190a5b2-0000-7000-8000-00000000000f';

function delivery(o: Partial<Delivery> & { channel?: string } = {}): Delivery {
  return {
    v: 1,
    source: 'delivery',
    parent: '17',
    key: 'k',
    channel: 'push',
    event: 'critical',
    subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' },
    target: { type: 'contact', userId: USER, contactId: CONTACT },
    cancelOnAck: false,
    ...o,
  } as unknown as Delivery;
}

const taken = (payload: Delivery): TakenRow => ({
  orgId: ORG,
  id: '42',
  kind: 'notify',
  message: { kind: 'delivery', payload },
  attempts: 0,
  maxAttempts: 5,
  createdAtMs: NOW,
  dueAtMs: null,
  nowMs: NOW,
});

interface World {
  contact?: Row | null;
  member?: boolean;
  devices?: Row[];
  incident?: Partial<Row> | null;
  template?: string | null;
  locale?: unknown;
  /** false: the schedule of a notice was deleted. */
  schedule?: boolean;
}

function database(world: World = {}) {
  const deleted: { values: readonly unknown[]; userId: string | undefined }[] = [];
  const scopes: { orgId: string; userId: string | undefined }[] = [];
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql.startsWith('SELECT id, type, value, verified_at FROM user_contacts')) {
        return world.contact === null ? [] : [world.contact ?? { id: CONTACT, type: 'push', value: 'on', verified_at: new Date(NOW - 1000) }];
      }
      if (sql.startsWith('SELECT user_id FROM memberships')) return world.member === false ? [] : [{ user_id: USER }];
      if (sql.includes('FROM devices')) {
        return (
          world.devices ?? [
            { id: IOS, platform: 'ios', push_token: IOS_TOKEN, critical_allowed: true },
            { id: ANDROID, platform: 'android', push_token: ANDROID_TOKEN, critical_allowed: false },
          ]
        );
      }
      if (sql.includes('FROM incidents i')) {
        if (world.incident === null) return [];
        return [
          {
            id: INCIDENT,
            number: 12,
            title: 'checkout down',
            status: 'triggered',
            severity: 'critical',
            env_id: ENV,
            started_at: new Date(NOW - 60_000),
            escalate_at: new Date(NOW + 300_000),
            env_name: 'Production',
            service_name: 'checkout',
            ...world.incident,
          },
        ];
      }
      if (sql.includes('SELECT u.id, u.name')) return [{ id: FROM, name: 'Anna' }];
      if (sql.includes('FROM users u')) return [{ locale: world.locale }];
      if (sql.includes('FROM schedules')) return world.schedule === false ? [] : [{ name: 'Backend' }];
      if (sql.includes('FROM slos')) return [{ name: 'API availability' }];
      if (sql.startsWith('SELECT timezone FROM orgs')) return [{ timezone: 'Europe/Moscow' }];
      if (sql.startsWith('SELECT body FROM message_templates')) return world.template == null ? [] : [{ body: world.template }];
      if (sql.startsWith('INSERT INTO ack_tokens')) return [{ expires_at: new Date(NOW + Number(values[6])) }];
      if (sql.startsWith('DELETE FROM devices')) return [{ id: values[1] }];
      return undefined;
    },
  );
  const app: PushTenantRunner = {
    tenant: (orgId, options, fn) => {
      scopes.push({ orgId, userId: options.userId });
      return fn({
        query: (sql, values = []) => {
          if (sql.startsWith('DELETE')) deleted.push({ values, userId: options.userId });
          return query(sql, values);
        },
      });
    },
  };
  return { app, statements, deleted, scopes };
}

function providers(apnsResult: ProviderResult = { kind: 'sent' }, fcmResult: ProviderResult = { kind: 'sent' }) {
  const apnsCalls: { token: string; message: ApnsMessage; options: unknown }[] = [];
  const fcmCalls: { token: string; message: FcmMessage; options: unknown }[] = [];
  return {
    apnsCalls,
    fcmCalls,
    apns: {
      send: (token: string, message: ApnsMessage, options: unknown) => {
        apnsCalls.push({ token, message, options });
        return Promise.resolve(apnsResult);
      },
    },
    fcm: {
      send: (token: string, message: FcmMessage, options: unknown) => {
        fcmCalls.push({ token, message, options });
        return Promise.resolve(fcmResult);
      },
    },
  };
}

const issue = () => ({ token: ACTION_TOKEN, hash: createHash('sha256').update(ACTION_TOKEN).digest() });
const signal = () => new AbortController().signal;

describe('PushSender', () => {
  it('makes one action token bound to the incident and the member, stores only its hash, and pushes it to every device', async () => {
    const db = database();
    const p = providers();
    const logger = memoryLogger();
    const sender = new PushSender({ app: db.app, logger, apns: p.apns, fcm: p.fcm, issue });
    expect(await sender.handle(taken(delivery()), signal())).toEqual({ kind: 'sent' });

    const insert = db.statements.find((s) => s.sql.startsWith('INSERT INTO ack_tokens'));
    expect(insert?.values.slice(2)).toEqual([INCIDENT, USER, issue().hash, ['ACK', 'ESCALATE', 'SNOOZE'], ACK_TOKEN_TTL_MS]);
    expect(insert?.values[0]).toBe(ORG);
    // the token itself is never written to the database
    expect(JSON.stringify(db.statements)).not.toContain(ACTION_TOKEN);
    // the rows the token references are share-locked first: company, then membership
    const order = db.statements.map((s) => s.sql);
    const company = order.findIndex((sql) => sql.startsWith('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE'));
    const member = order.findIndex((sql) => sql.startsWith('SELECT user_id FROM memberships') && sql.endsWith('FOR KEY SHARE'));
    expect(company).toBeGreaterThanOrEqual(0);
    expect(member).toBeGreaterThan(company);
    expect(order.findIndex((sql) => sql.startsWith('INSERT INTO ack_tokens'))).toBeGreaterThan(member);

    expect(p.apnsCalls).toHaveLength(1);
    expect(p.apnsCalls[0]?.token).toBe(IOS_TOKEN);
    expect(p.apnsCalls[0]?.message.level).toBe('critical');
    expect(p.apnsCalls[0]?.options).toEqual({ expiresAtMs: NOW + ACK_TOKEN_TTL_MS, collapseId: INCIDENT });
    expect((p.apnsCalls[0]?.message.payload['dozor'] as Record<string, unknown>)['action_token']).toBe(ACTION_TOKEN);
    expect(p.fcmCalls[0]?.token).toBe(ANDROID_TOKEN);
    expect(p.fcmCalls[0]?.message.priority).toBe('HIGH');
    expect(p.fcmCalls[0]?.message.data['action_token']).toBe(ACTION_TOKEN);
    expect(p.fcmCalls[0]?.options).toEqual({ ttlMs: ACK_TOKEN_TTL_MS, collapseKey: INCIDENT });
    expect(p.apnsCalls[0]?.message.payload['aps']).toMatchObject({ alert: { title: 'Критический инцидент #12: checkout down', body: 'Сервис: checkout\nОкружение: Production\nНачало: 2026-12-05T02:59:00.000Z' } });
  });

  it('the alert is in the language of the member: en is English, ru and anything else Russian', async () => {
    const english = database({ locale: 'en' });
    const p = providers();
    await new PushSender({ app: english.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery()), signal());
    expect(p.apnsCalls[0]?.message.payload['aps']).toMatchObject({
      alert: { title: 'Critical incident #12: checkout down', body: 'Service: checkout\nEnvironment: Production\nStarted: 2026-12-05T02:59:00.000Z' },
    });
    expect(english.statements.filter((s) => s.sql.includes('FROM users u'))).toHaveLength(1);
    for (const locale of ['ru', null, undefined, 'de', 5, 'EN']) {
      const db = database({ locale });
      const q = providers();
      await new PushSender({ app: db.app, logger: memoryLogger(), apns: q.apns, fcm: q.fcm, issue }).handle(taken(delivery()), signal());
      expect(q.apnsCalls[0]?.message.payload['aps']).toMatchObject({ alert: { title: 'Критический инцидент #12: checkout down' } });
    }
  });

  it('a device of the member without critical-alert permission gets a time-sensitive alert', async () => {
    const db = database({ devices: [{ id: IOS, platform: 'ios', push_token: IOS_TOKEN, critical_allowed: false }] });
    const p = providers();
    await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery()), signal());
    expect(p.apnsCalls[0]?.message.level).toBe('time-sensitive');
  });

  it('a recovery and a resolved incident get no token (nothing to act on)', async () => {
    for (const [event, status] of [
      ['recovery', 'resolved'],
      ['critical', 'resolved'],
    ] as const) {
      const db = database({ incident: { status } });
      const p = providers();
      await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery({ event })), signal());
      expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(false);
      expect(p.apnsCalls[0]?.message.payload['dozor']).not.toHaveProperty('action_token');
      expect(p.fcmCalls[0]?.message.priority).toBe('NORMAL');
    }
  });

  it('an acknowledged incident still gets a token on an escalation (ESCALATE still applies)', async () => {
    const db = database({ incident: { status: 'acknowledged' } });
    const p = providers();
    await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery({ event: 'escalation' })), signal());
    expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(true);
  });

  it('an invalid device is removed in a scope of its member, only while it holds the refused token; the other device still counts', async () => {
    const db = database();
    const p = providers({ kind: 'device_invalid', reason: 'apns.410_Unregistered' }, { kind: 'sent' });
    const logger = memoryLogger();
    expect(await new PushSender({ app: db.app, logger, apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery()), signal())).toEqual({ kind: 'sent' });
    expect(db.deleted).toEqual([{ values: [USER, IOS, IOS_TOKEN], userId: USER }]);
    expect(logger.events()).toEqual(['notifier.push_device_failed', 'notifier.push_device_removed']);
    // no device token, action token or text in any log line
    const lines = JSON.stringify(logger.lines);
    for (const secret of [IOS_TOKEN, ANDROID_TOKEN, ACTION_TOKEN, 'checkout down']) expect(lines).not.toContain(secret);
  });

  it('FCM UNREGISTERED removes the Android device; every device invalid fails the row', async () => {
    const db = database({ devices: [{ id: ANDROID, platform: 'android', push_token: ANDROID_TOKEN, critical_allowed: false }] });
    const p = providers({ kind: 'sent' }, { kind: 'device_invalid', reason: 'fcm.404_UNREGISTERED' });
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery()), signal())).toEqual({
      kind: 'failed',
      reason: 'push.devices_invalid',
    });
    expect(db.deleted).toEqual([{ values: [USER, ANDROID, ANDROID_TOKEN], userId: USER }]);
  });

  it('nothing to send to: no device, a contact gone or unverified, a member gone, an incident gone -> cancelled without a token', async () => {
    const cases: [World, string][] = [
      [{ devices: [] }, 'no_device'],
      [{ contact: null }, 'recipient_gone'],
      [{ contact: { id: CONTACT, type: 'push', value: 'on', verified_at: null } }, 'recipient_gone'],
      [{ contact: { id: CONTACT, type: 'email', value: 'a@b.c', verified_at: new Date() } }, 'recipient_gone'],
      [{ member: false }, 'recipient_gone'],
      [{ incident: null }, 'incident_gone'],
    ];
    for (const [world, reason] of cases) {
      const db = database(world);
      const p = providers();
      expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery()), signal())).toEqual({ kind: 'cancelled', reason });
      expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(false);
      expect(p.apnsCalls).toEqual([]);
    }
  });

  it('a later personal step of an incident acknowledged meanwhile is cancelled', async () => {
    const db = database({ incident: { status: 'acknowledged' } });
    const p = providers();
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(delivery({ cancelOnAck: true })), signal())).toEqual({
      kind: 'cancelled',
      reason: 'incident_acknowledged',
    });
  });

  it('only devices of a configured provider are sent to; none of them retries the row (another instance may have the provider)', async () => {
    const db = database();
    const p = providers();
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: null, issue }).handle(taken(delivery()), signal())).toEqual({ kind: 'sent' });
    expect(p.apnsCalls).toHaveLength(1);
    const androidOnly = database({ devices: [{ id: ANDROID, platform: 'android', push_token: ANDROID_TOKEN, critical_allowed: false }] });
    expect(await new PushSender({ app: androidOnly.app, logger: memoryLogger(), apns: p.apns, fcm: null, issue }).handle(taken(delivery()), signal())).toEqual({
      kind: 'retry',
      reason: 'push.no_provider_for_devices',
    });
    expect(() => new PushSender({ app: db.app, logger: memoryLogger(), apns: null, fcm: null })).toThrow(RangeError);
  });

  it('a page without an incident (round_invalid) goes out without a token', async () => {
    const db = database();
    const p = providers();
    const payload = delivery({
      event: 'round_invalid',
      subject: { type: 'round_invalid', checkId: INCIDENT, envId: ENV, roundAt: NOW, field: 'incident.status' },
    });
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(taken(payload), signal())).toEqual({ kind: 'sent' });
    expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(false);
    expect(p.apnsCalls[0]?.message.payload['dozor']).toBeUndefined();
  });

  it('refuses a delivery of another channel and a company channel target', async () => {
    const db = database();
    const p = providers();
    const sender = new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue });
    expect(await sender.handle(taken(delivery({ channel: 'email' })), signal())).toEqual({ kind: 'failed', reason: 'not_a_push' });
    expect(await sender.handle(taken(delivery({ target: { type: 'channel', channelId: CONTACT } })), signal())).toEqual({ kind: 'failed', reason: 'push.channel_target' });
  });
});

describe('combine: the outcome of a row from its devices', () => {
  it.each<[ProviderResult[], unknown]>([
    [[], { kind: 'cancelled', reason: 'no_device' }],
    [[{ kind: 'failed', reason: 'a' }, { kind: 'sent' }], { kind: 'sent' }],
    [[{ kind: 'failed', reason: 'a' }, { kind: 'retry', reason: 'b' }], { kind: 'retry', reason: 'b' }],
    [[{ kind: 'retry', reason: 'b', retryAfterMs: 9000 }, { kind: 'retry', reason: 'c', retryAfterMs: 3000 }], { kind: 'retry', reason: 'b', retryAfterMs: 3000 }],
    [[{ kind: 'retry', reason: 'b', retryAfterMs: 9000 }, { kind: 'retry', reason: 'c' }], { kind: 'retry', reason: 'b' }],
    [[{ kind: 'device_invalid', reason: 'x' }, { kind: 'failed', reason: 'y' }], { kind: 'failed', reason: 'y' }],
    [[{ kind: 'device_invalid', reason: 'x' }], { kind: 'failed', reason: 'push.devices_invalid' }],
  ])('%j', (results, expected) => {
    expect(combine(results)).toEqual(expected);
  });
});

describe('pushTexts', () => {
  const facts = {
    event: 'warning' as const,
    incidentNumber: 3,
    title: 'slow',
    severity: 'warning' as const,
    envName: 'Prod',
    serviceName: 'api',
    startedAtMs: null,
    timeZone: 'UTC',
  };

  it('the subject is the title, the built-in lines are the body; a push template of the company replaces the body', () => {
    expect(pushTexts(facts, null)).toEqual({ title: 'Предупреждение #3: slow', body: 'Сервис: api\nОкружение: Prod', problems: [] });
    expect(pushTexts(facts, 'Сервис {{service.name}} в {{env.name}}')).toEqual({ title: 'Предупреждение #3: slow', body: 'Сервис api в Prod', problems: [] });
  });

  it('a template that cannot be rendered falls back to the built-in body and is reported', () => {
    const texts = pushTexts(facts, '{{nope}}');
    expect(texts.body).toBe('Сервис: api\nОкружение: Prod');
    expect(texts.problems[0]).toBe('notifier.template_unrenderable');
  });
});

// ---- notices (T-340): swap notices, shift reminders, SLO burn alerts to a person ----

describe('PushSender notices', () => {
  const swap = oncallSwapPayload({ event: 'oncall.swap.requested', userId: USER, requestId: INCIDENT, scheduleId: ENV, fromUserId: FROM, toUserId: USER, startsAt: NOW + 3_600_000, endsAt: NOW + 7_200_000 });
  const burn = sloBurnPayload({ audience: 'admins', sloId: ENV, ruleId: 'x14-1h', windowMs: 3_600_000, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: NOW - 3_540_000, at: NOW });
  const notice = (about: Notice['about'], over: Partial<Notice> = {}): Notice => ({
    v: 1,
    source: 'notice',
    parent: '40',
    key: 'k',
    channel: 'push',
    about,
    target: { type: 'contact', userId: USER, contactId: CONTACT },
    ...over,
  });
  const takenNotice = (payload: Notice): TakenRow => ({ ...taken(delivery()), message: { kind: 'notice', payload } });

  it('pushes the notice to every device of the member without an action token, in their language, as an ordinary alert', async () => {
    const db = database({ locale: 'en' });
    const p = providers();
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(takenNotice(notice(swap)), signal())).toEqual({ kind: 'sent' });
    expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO ack_tokens'))).toBe(false);
    expect(p.apnsCalls[0]?.message.payload['aps']).toMatchObject({ alert: { title: 'Shift swap request from Anna' }, 'interruption-level': 'active' });
    expect(p.apnsCalls[0]?.message.payload).not.toHaveProperty('dozor');
    expect(p.apnsCalls[0]?.message.priority).toBe(5);
    expect(p.apnsCalls[0]?.options).toEqual({ expiresAtMs: NOW + 60 * 60_000, collapseId: null });
    expect(p.fcmCalls[0]?.message).toMatchObject({ priority: 'NORMAL', data: { event: 'oncall.swap.requested', severity: 'warning', alert_title: 'Shift swap request from Anna' } });
    expect(p.fcmCalls[0]?.message.data).not.toHaveProperty('action_token');
    expect(String(p.fcmCalls[0]?.message.data['alert_body'])).toContain('Schedule: Backend');
  });

  it('a critical burn alert is critical without breaking through (nothing to act on): priority 10, still active', async () => {
    const db = database();
    const p = providers();
    await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(takenNotice(notice(burn)), signal());
    expect(p.apnsCalls[0]?.message).toMatchObject({ priority: 10, level: 'active' });
    expect(p.fcmCalls[0]?.message.data).toMatchObject({ event: 'slo_burn', severity: 'critical' });
  });

  it('cancels when the contact, the membership, the devices or the schedule are gone; fails a push to a company channel', async () => {
    const cases: readonly (readonly [World, string])[] = [
      [{ contact: null }, 'recipient_gone'],
      [{ member: false }, 'recipient_gone'],
      [{ devices: [] }, 'no_device'],
      [{ schedule: false }, 'schedule_gone'],
    ];
    for (const [world, reason] of cases) {
      const db = database(world);
      const p = providers();
      expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(takenNotice(notice(swap)), signal())).toEqual({ kind: 'cancelled', reason });
      expect(p.apnsCalls.length + p.fcmCalls.length).toBe(0);
    }
    const db = database();
    const p = providers();
    const toChannel = notice(swap, { target: { type: 'channel', channelId: ENV } });
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(takenNotice(toChannel), signal())).toEqual({ kind: 'failed', reason: 'push.channel_target' });
    expect(await new PushSender({ app: db.app, logger: memoryLogger(), apns: p.apns, fcm: p.fcm, issue }).handle(takenNotice(notice(swap, { channel: 'email' })), signal())).toEqual({ kind: 'failed', reason: 'not_a_push' });
  });
});
