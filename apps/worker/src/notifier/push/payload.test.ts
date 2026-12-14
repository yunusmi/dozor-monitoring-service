import { createHash } from 'node:crypto';
import { ApnsPayload, FcmDataMessage, PushData } from '@dozor/contracts/push';
import { describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { fakeQuery, memoryLogger } from '../core/fakes.test-support.ts';
import { type Delivery, incidentNotifyPayload, type IncidentNotify } from '../core/payload.ts';
import {
  ALERT_BODY_MAX,
  ALERT_TITLE_MAX,
  apnsMessage,
  type ApnsMessage,
  clip,
  fcmMessage,
  type FcmMessage,
  INCIDENT_TITLE_MAX,
  MAX_PUSH_BYTES,
  type PageOrigin,
  pageLevel,
  type PushContent,
} from './payload.ts';
import { loadPageOrigin, PushSender } from './sender.ts';

const INCIDENT = {
  id: '0190a5b2-0000-7000-8000-000000000001',
  number: 42,
  severity: 'critical' as const,
  title: 'checkout API down',
  envId: '0190a5b2-0000-7000-8000-000000000002',
  escalateAtMs: Date.UTC(2026, 11, 5, 3, 10),
};
const TOKEN = `dz_ack_${'a'.repeat(49)}`;

const content = (o: Partial<PushContent> = {}): PushContent => ({
  event: 'critical',
  severity: 'critical',
  alertTitle: 'Критический инцидент #42: checkout API down',
  alertBody: 'Сервис: checkout\nОкружение: Production',
  incident: INCIDENT,
  actionToken: TOKEN,
  // The shapes below are the ones of before T-314; the recipient has its own block.
  recipient: null,
  ...o,
});

describe('APNs payload', () => {
  it('a critical incident on a device that allows critical alerts: interruption-level critical, critical sound at full volume, the actions', () => {
    const message = apnsMessage(content(), true);
    expect(message.level).toBe('critical');
    expect(message.priority).toBe(10);
    expect(message.payload).toEqual({
      aps: {
        alert: { title: 'Критический инцидент #42: checkout API down', body: 'Сервис: checkout\nОкружение: Production' },
        category: 'INCIDENT',
        'interruption-level': 'critical',
        sound: { critical: 1, name: 'default', volume: 1 },
        'thread-id': INCIDENT.id,
      },
      dozor: {
        incident_id: INCIDENT.id,
        number: '42',
        severity: 'critical',
        title: 'checkout API down',
        env_id: INCIDENT.envId,
        escalate_at: '2026-12-05T03:10:00.000Z',
        action_token: TOKEN,
      },
    });
    // the shape the iOS app reads
    expect(ApnsPayload.safeParse(message.payload).success).toBe(true);
  });

  it('critical without the critical-alerts permission: time-sensitive with the normal sound', () => {
    const message = apnsMessage(content(), false);
    expect(message.payload['aps']).toMatchObject({ 'interruption-level': 'time-sensitive', sound: 'default', category: 'INCIDENT' });
    expect(message.priority).toBe(10);
    expect(ApnsPayload.safeParse(message.payload).success).toBe(true);
  });

  it('a warning is a normal alert (active, default sound, priority 5), still with the actions', () => {
    const message = apnsMessage(content({ event: 'warning', severity: 'warning', incident: { ...INCIDENT, severity: 'warning' } }), true);
    expect(message.level).toBe('active');
    expect(message.priority).toBe(5);
    expect(message.payload['aps']).toMatchObject({ 'interruption-level': 'active', sound: 'default', category: 'INCIDENT' });
    expect(ApnsPayload.safeParse(message.payload).success).toBe(true);
  });

  it('an escalation of a critical incident is critical too', () => {
    expect(apnsMessage(content({ event: 'escalation' }), true).level).toBe('critical');
  });

  it('a recovery carries no token and no actions, and is never critical', () => {
    const message = apnsMessage(content({ event: 'recovery', actionToken: null }), true);
    expect(message.level).toBe('active');
    const aps = message.payload['aps'] as Record<string, unknown>;
    expect(aps['category']).toBeUndefined();
    expect(aps['sound']).toBe('default');
    expect(message.payload['dozor']).not.toHaveProperty('action_token');
  });

  it('a page without an incident (round_invalid) has no `dozor` part', () => {
    const message = apnsMessage(content({ event: 'round_invalid', incident: null, actionToken: null }), true);
    expect(message.payload['dozor']).toBeUndefined();
    expect(message.level).toBe('active');
  });

  it('no escalation time: escalate_at is absent', () => {
    const message = apnsMessage(content({ incident: { ...INCIDENT, escalateAtMs: null } }), true);
    expect(message.payload['dozor']).not.toHaveProperty('escalate_at');
  });

  it('a huge body is cut until the payload fits in 4 KB, without a broken character', () => {
    const message = apnsMessage(content({ alertBody: '😀'.repeat(5000), alertTitle: 'Ж'.repeat(500), incident: { ...INCIDENT, title: 'Щ'.repeat(1000) } }), true);
    const size = Buffer.byteLength(JSON.stringify(message.payload));
    expect(size).toBeLessThanOrEqual(MAX_PUSH_BYTES);
    const alert = (message.payload['aps'] as { alert: { title: string; body: string } }).alert;
    expect(alert.title).toHaveLength(200);
    expect(alert.body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(ApnsPayload.safeParse(message.payload).success).toBe(true);
  });
});

describe('FCM data message', () => {
  it('a critical incident: priority HIGH, the channel critical, every value a string', () => {
    const message = fcmMessage(content());
    expect(message.priority).toBe('HIGH');
    expect(message.data).toEqual({
      incident_id: INCIDENT.id,
      number: '42',
      severity: 'critical',
      title: 'checkout API down',
      env_id: INCIDENT.envId,
      escalate_at: '2026-12-05T03:10:00.000Z',
      action_token: TOKEN,
      event: 'critical',
      alert_title: 'Критический инцидент #42: checkout API down',
      alert_body: 'Сервис: checkout\nОкружение: Production',
      channel: 'critical',
    });
    expect(Object.values(message.data).every((value) => typeof value === 'string')).toBe(true);
    expect(FcmDataMessage.safeParse({ data: message.data }).success).toBe(true);
  });

  it('a warning: priority NORMAL and no critical channel', () => {
    const message = fcmMessage(content({ event: 'warning', severity: 'warning', incident: { ...INCIDENT, severity: 'warning' } }));
    expect(message.priority).toBe('NORMAL');
    expect(message.data).not.toHaveProperty('channel');
    expect(FcmDataMessage.safeParse({ data: message.data }).success).toBe(true);
  });

  it('a recovery: NORMAL, no token', () => {
    const message = fcmMessage(content({ event: 'recovery', actionToken: null }));
    expect(message.priority).toBe('NORMAL');
    expect(message.data).not.toHaveProperty('action_token');
  });

  it('stays within 4 KB', () => {
    const message = fcmMessage(content({ alertBody: 'я'.repeat(10_000) }));
    expect(Buffer.byteLength(JSON.stringify(message.data))).toBeLessThanOrEqual(MAX_PUSH_BYTES);
  });
});

describe('clip', () => {
  it('replaces control and bidi characters, keeps line ends only in a body', () => {
    expect(clip('a\u0000b‮c\nd', 100)).toBe('a b c d');
    expect(clip('a\u0000b\nd', 100, true)).toBe('a b\nd');
  });

  it('never splits a surrogate pair', () => {
    expect(clip('😀😀', 3)).toBe('😀');
  });
});

describe('the recipient (T-314): the user id of the person paged, so the app of another account refuses the page (T-317)', () => {
  const USER = '0190a5b2-0000-7000-8000-0000000000aa';

  it('APNs: in the `dozor` part of an incident page, also of a recovery; it validates for the app', () => {
    for (const page of [content({ recipient: USER }), content({ recipient: USER, event: 'recovery', actionToken: null })]) {
      const { payload } = apnsMessage(page, true);
      expect(payload['dozor']).toMatchObject({ recipient: USER });
      expect(ApnsPayload.parse(payload).dozor?.recipient).toBe(USER);
    }
  });

  it('APNs: a page without an incident has no `dozor`, so no recipient (it carries no token, nothing to act on)', () => {
    const { payload } = apnsMessage(content({ recipient: USER, event: 'round_invalid', incident: null, actionToken: null }), true);
    expect(payload).not.toHaveProperty('dozor');
    expect(JSON.stringify(payload)).not.toContain(USER);
  });

  it('FCM: in the data of every message, with and without an incident; it validates for the app', () => {
    const incident = fcmMessage(content({ recipient: USER })).data;
    expect(incident['recipient']).toBe(USER);
    expect(FcmDataMessage.parse({ data: incident }).data.recipient).toBe(USER);
    const notice = fcmMessage(content({ recipient: USER, event: 'round_invalid', incident: null, actionToken: null })).data;
    expect(Object.keys(notice).sort()).toEqual(['alert_body', 'alert_title', 'event', 'recipient', 'severity']);
    expect(FcmDataMessage.parse({ data: notice }).data.recipient).toBe(USER);
  });

  it.each(['', 'not-a-user', `${USER} `, ` ${USER}`, `${USER}\n`, USER.replaceAll('-', ''), 'x'.repeat(5000)])(
    'anything but a user id (%j) is left out, and the page still validates (the app treats it as not its own)',
    (bad) => {
      const apns = apnsMessage(content({ recipient: bad }), true).payload;
      expect(apns['dozor']).not.toHaveProperty('recipient');
      expect(ApnsPayload.safeParse(apns).success).toBe(true);
      const { data } = fcmMessage(content({ recipient: bad, event: 'round_invalid', incident: null, actionToken: null }));
      expect(data).not.toHaveProperty('recipient');
      expect(FcmDataMessage.safeParse({ data }).success).toBe(true);
    },
  );

  it('a null recipient is left out: nothing is invented', () => {
    expect(apnsMessage(content(), true).payload['dozor']).not.toHaveProperty('recipient');
    expect(fcmMessage(content()).data).not.toHaveProperty('recipient');
  });

  it('a huge body is still cut to 4 KB with the recipient on board, and the recipient survives', () => {
    const apns = apnsMessage(content({ recipient: USER, alertBody: 'я'.repeat(10_000) }), true).payload;
    expect(Buffer.byteLength(JSON.stringify(apns))).toBeLessThanOrEqual(MAX_PUSH_BYTES);
    expect(apns['dozor']).toMatchObject({ recipient: USER });
    const { data } = fcmMessage(content({ recipient: USER, alertBody: 'я'.repeat(10_000) }));
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(MAX_PUSH_BYTES);
    expect(data['recipient']).toBe(USER);
  });
});

describe('against the contracts of the mobile apps (T-304: action_token, category and dozor optional, thread-id, FCM event and alert text)', () => {
  it('a recovery (no token, no category) and a round_invalid page (no dozor) validate for APNs; a recovery validates for FCM', () => {
    const recovery = content({ event: 'recovery', actionToken: null });
    const apns = apnsMessage(recovery, true).payload;
    expect(ApnsPayload.safeParse(apns).success).toBe(true);
    expect(apns).not.toHaveProperty('aps.category');
    expect(FcmDataMessage.safeParse({ data: fcmMessage(recovery).data }).success).toBe(true);
    const invalid = apnsMessage(content({ event: 'round_invalid', incident: null, actionToken: null }), true).payload;
    expect(ApnsPayload.safeParse(invalid).success).toBe(true);
    expect(invalid).not.toHaveProperty('dozor');
  });

  it('a round_invalid page validates for FCM too: no incident fields, no token', () => {
    const invalid = content({ event: 'round_invalid', incident: null, actionToken: null });
    const { data } = fcmMessage(invalid);
    expect(Object.keys(data).sort()).toEqual(['alert_body', 'alert_title', 'event', 'severity']);
    expect(FcmDataMessage.safeParse({ data }).success).toBe(true);
    // an incident push still needs its incident fields on the APNs side
    expect(ApnsPayload.safeParse({ aps: { alert: { title: 't', body: 'b' }, 'interruption-level': 'active' }, dozor: { severity: 'critical' } }).success).toBe(false);
  });
});

describe('the escalation level of the page (T-312): with the action token, the app sends it as expect_level', () => {
  const USER = '0190a5b2-0000-7000-8000-0000000000aa';

  it('APNs and FCM carry it as a string beside the token, and both validate for the apps', () => {
    const page = content({ incident: { ...INCIDENT, escalationLevel: 2 } });
    const apns = apnsMessage(page, true).payload;
    expect(apns['dozor']).toMatchObject({ action_token: TOKEN, escalation_level: '2' });
    expect(ApnsPayload.parse(apns).dozor?.escalation_level).toBe('2');
    const { data } = fcmMessage(page);
    expect(data).toMatchObject({ action_token: TOKEN, escalation_level: '2' });
    expect(FcmDataMessage.parse({ data }).data.escalation_level).toBe('2');
  });

  it('level 0 (nobody escalated yet) is a level too', () => {
    const page = content({ incident: { ...INCIDENT, escalationLevel: 0 } });
    expect(apnsMessage(page, true).payload['dozor']).toMatchObject({ escalation_level: '0' });
    expect(fcmMessage(page).data['escalation_level']).toBe('0');
  });

  it('no token, no level: a recovery or a resolved incident has nothing to escalate', () => {
    const page = content({ event: 'recovery', actionToken: null, incident: { ...INCIDENT, escalationLevel: 2 } });
    expect(apnsMessage(page, true).payload['dozor']).not.toHaveProperty('escalation_level');
    expect(fcmMessage(page).data).not.toHaveProperty('escalation_level');
  });

  it('a page without an incident (round_invalid, a notice) carries none', () => {
    const page = content({ event: 'round_invalid', incident: null, actionToken: null, recipient: USER });
    expect(JSON.stringify(apnsMessage(page, true).payload)).not.toContain('escalation_level');
    expect(fcmMessage(page).data).not.toHaveProperty('escalation_level');
  });

  it.each([null, undefined, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000, Number.MAX_SAFE_INTEGER + 1])(
    'a level not known or not a whole number within the contract (%s) is left out, and the page still validates',
    (bad) => {
      // undefined: a builder that does not state the level at all
      const page = content({ incident: bad === undefined ? INCIDENT : { ...INCIDENT, escalationLevel: bad } });
      const apns = apnsMessage(page, true).payload;
      expect(apns['dozor']).not.toHaveProperty('escalation_level');
      expect(apns['dozor']).toHaveProperty('action_token', TOKEN);
      expect(ApnsPayload.safeParse(apns).success).toBe(true);
      const { data } = fcmMessage(page);
      expect(data).not.toHaveProperty('escalation_level');
      expect(FcmDataMessage.safeParse({ data }).success).toBe(true);
    },
  );

  it('the largest page (every field at its limit, 3-byte characters, the longest token) fits in 4 KB with the level on board', () => {
    const page = content({
      alertTitle: '漢'.repeat(ALERT_TITLE_MAX * 2),
      alertBody: '漢'.repeat(ALERT_BODY_MAX * 10),
      incident: { ...INCIDENT, number: 9_999_999_999, title: '漢'.repeat(INCIDENT_TITLE_MAX * 2), escalationLevel: 999_999 },
      actionToken: 'T'.repeat(512),
      recipient: USER,
    });
    const apns = apnsMessage(page, true).payload;
    expect(Buffer.byteLength(JSON.stringify(apns))).toBeLessThanOrEqual(MAX_PUSH_BYTES);
    expect(ApnsPayload.parse(apns).dozor).toMatchObject({ escalation_level: '999999', recipient: USER, action_token: 'T'.repeat(512) });
    const { data } = fcmMessage(page);
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(MAX_PUSH_BYTES);
    expect(FcmDataMessage.parse({ data }).data).toMatchObject({ escalation_level: '999999', recipient: USER });
  });

  it('contracts: additive (a push without it parses), a decimal string of at most 6 digits', () => {
    const data = { incident_id: INCIDENT.id, number: '42', severity: 'critical', title: 'x', env_id: INCIDENT.envId, action_token: TOKEN };
    expect(PushData.parse(data)).not.toHaveProperty('escalation_level');
    for (const good of ['0', '1', '17', '999999']) expect(PushData.parse({ ...data, escalation_level: good }).escalation_level).toBe(good);
    for (const bad of ['', '-1', '01', '1.5', ' 1', '1 ', '1e3', '1000000', 'x', 1, null]) {
      expect(PushData.safeParse({ ...data, escalation_level: bad }).success).toBe(false);
    }
  });
});

describe('pageLevel: the level of the page, never a later one', () => {
  const origin = (o: Partial<PageOrigin> = {}): PageOrigin => ({ audience: 'step0', index: null, steppedSince: false, ...o });

  it('an escalation page: the index its step set, whatever the incident did later', () => {
    expect(pageLevel(origin({ audience: 'escalation', index: 1 }), 1)).toBe(1);
    expect(pageLevel(origin({ audience: 'escalation', index: 1, steppedSince: true }), 3)).toBe(1);
  });

  it('an escalation page whose index is above the stored level (a row nobody wrote) or malformed: none', () => {
    expect(pageLevel(origin({ audience: 'escalation', index: 2 }), 1)).toBeNull();
    for (const index of [-1, 0.5, Number.NaN]) expect(pageLevel(origin({ audience: 'escalation', index }), 3)).toBeNull();
  });

  it('any other page: the stored level while no escalation was written after it; none once one was', () => {
    for (const audience of ['step0', 'repeat', 'incident', 'admins', 'escalation']) {
      expect(pageLevel(origin({ audience }), 2)).toBe(2);
      expect(pageLevel(origin({ audience, steppedSince: true }), 2)).toBeNull();
    }
  });

  it('no origin, or a stored level that is not a whole number >= 0: none (fails closed)', () => {
    expect(pageLevel(null, 2)).toBeNull();
    for (const current of [null, undefined, '2', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(pageLevel(origin(), current)).toBeNull();
      expect(pageLevel(origin({ audience: 'escalation', index: 0 }), current)).toBeNull();
    }
  });
});

// The sender side of T-312 (sender.ts loadPageOrigin and its use in PushSender). It lives here because sender.test.ts is not in the
// files of T-312; the database side of the outbox statements is for push.integration.ts.
describe('the sender reads the level of the page from the fan-out message (sender.ts)', () => {
  const ORG = '0190a5b2-0000-7000-8000-00000000000a';
  const USER = '0190a5b2-0000-7000-8000-00000000000b';
  const CONTACT = '0190a5b2-0000-7000-8000-00000000000c';
  const OTHER = '0190a5b2-0000-7000-8000-0000000000ff';
  const NOW = Date.UTC(2026, 11, 5, 3, 0);
  const PARENT = '17';

  const notify = (o: Partial<Omit<IncidentNotify, 'v' | 'source'>> = {}): IncidentNotify =>
    incidentNotifyPayload({ incidentId: INCIDENT.id, envId: INCIDENT.envId, severity: 'critical', reason: 'opened', audience: 'step0', ...o });

  const delivery = (o: { audience?: IncidentNotify['audience']; event?: Delivery['event'] } = {}): Delivery => ({
    v: 1,
    source: 'delivery',
    parent: PARENT,
    key: 'k',
    channel: 'push',
    event: o.event ?? 'critical',
    subject: { type: 'incident', incidentId: INCIDENT.id, envId: INCIDENT.envId, severity: 'critical', reason: 'opened', audience: o.audience ?? 'step0' },
    target: { type: 'contact', userId: USER, contactId: CONTACT },
    cancelOnAck: false,
  });

  interface World {
    readonly parent?: { readonly kind: string; readonly payload: unknown } | null;
    readonly later?: boolean;
    readonly level?: unknown;
    readonly status?: string;
  }

  function database(world: World) {
    return fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.startsWith('SELECT id, type, value, verified_at FROM user_contacts')) return [{ id: CONTACT, type: 'push', value: 'on', verified_at: new Date(NOW - 1000) }];
        if (sql.startsWith('SELECT user_id FROM memberships')) return [{ user_id: USER }];
        if (sql.includes('FROM devices')) {
          return [
            { id: '0190a5b2-0000-7000-8000-000000000101', platform: 'ios', push_token: 'ab'.repeat(32), critical_allowed: true },
            { id: '0190a5b2-0000-7000-8000-000000000102', platform: 'android', push_token: `fcm_${'z'.repeat(150)}`, critical_allowed: false },
          ];
        }
        if (sql.includes('FROM incidents i')) {
          return [
            {
              id: INCIDENT.id,
              number: 42,
              title: 'checkout API down',
              status: world.status ?? 'triggered',
              severity: 'critical',
              env_id: INCIDENT.envId,
              started_at: new Date(NOW - 60_000),
              escalate_at: new Date(NOW + 300_000),
              escalation_level: 'level' in world ? world.level : 2,
              env_name: 'Production',
              service_name: 'checkout',
            },
          ];
        }
        if (sql.startsWith('INSERT INTO ack_tokens')) return [{ expires_at: new Date(NOW + Number(values[6])) }];
        if (sql.startsWith('SELECT kind, payload FROM outbox')) {
          const parent = world.parent === undefined ? { kind: 'notify', payload: notify() } : world.parent;
          return parent === null ? [] : [parent];
        }
        if (sql.startsWith('SELECT 1 FROM outbox')) return world.later === true ? [{ '?column?': 1 }] : [];
        return undefined;
      },
    );
  }

  async function send(world: World, d: Delivery = delivery()) {
    const db = database(world);
    const apns: ApnsMessage[] = [];
    const fcm: FcmMessage[] = [];
    const sender = new PushSender({
      app: { tenant: (_orgId, _options, fn) => fn({ query: db.query }) },
      logger: memoryLogger(),
      apns: { send: (_token, message) => (apns.push(message), Promise.resolve({ kind: 'sent' })) },
      fcm: { send: (_token, message) => (fcm.push(message), Promise.resolve({ kind: 'sent' })) },
      issue: () => ({ token: TOKEN, hash: createHash('sha256').update(TOKEN).digest() }),
    });
    const row: TakenRow = { orgId: ORG, id: '42', kind: 'notify', message: { kind: 'delivery', payload: d }, attempts: 0, maxAttempts: 5, createdAtMs: NOW, dueAtMs: null, nowMs: NOW };
    expect(await sender.handle(row, new AbortController().signal)).toEqual({ kind: 'sent' });
    const outbox = db.statements.filter((s) => s.sql.includes('FROM outbox'));
    return { apns: apns[0]?.payload['dozor'] as Record<string, unknown> | undefined, fcm: fcm[0]?.data, outbox };
  }

  it('an opening page with a token: the stored level, on iOS and Android; the escalation messages are looked for after the parent, of this incident', async () => {
    const sent = await send({});
    expect(sent.apns).toMatchObject({ action_token: TOKEN, escalation_level: '2' });
    expect(sent.fcm).toMatchObject({ action_token: TOKEN, escalation_level: '2' });
    expect(sent.outbox.map((s) => s.values)).toEqual([
      [ORG, PARENT],
      [ORG, PARENT, INCIDENT.id],
    ]);
    expect(sent.outbox[1]?.sql).toMatch(/id > \$2/);
    expect(sent.outbox[1]?.sql).toMatch(/payload->>'audience' = 'escalation'/);
  });

  it('an escalation written after the page: no level (the stored one is later than the page)', async () => {
    const sent = await send({ later: true });
    expect(sent.apns).toHaveProperty('action_token', TOKEN);
    expect(sent.apns).not.toHaveProperty('escalation_level');
    expect(sent.fcm).not.toHaveProperty('escalation_level');
  });

  it('an escalation page: the index of its message, even when the incident went further, without looking at the later outbox', async () => {
    const parent = { kind: 'notify', payload: notify({ reason: 'escalation', audience: 'escalation', index: 1 }) };
    const sent = await send({ parent, level: 3, later: true }, delivery({ audience: 'escalation', event: 'escalation' }));
    expect(sent.apns).toMatchObject({ escalation_level: '1' });
    expect(sent.fcm).toMatchObject({ escalation_level: '1' });
    expect(sent.outbox).toHaveLength(1);
  });

  it.each([
    ['the parent is gone', null],
    ['the parent is about another incident', { kind: 'notify', payload: notify({ incidentId: OTHER }) }],
    ['the parent has another audience', { kind: 'notify', payload: notify({ reason: 'repeat', audience: 'repeat' }) }],
    ['the parent is not an incident message', { kind: 'notify', payload: { v: 1, source: 'round_invalid' } }],
    ['the parent is of another kind', { kind: 'webhook', payload: notify() }],
    ['the parent payload is malformed', { kind: 'notify', payload: { ...notify(), index: 'one' } }],
  ])('%s: no level, the page goes out with its token', async (_name, parent) => {
    const sent = await send({ parent });
    expect(sent.apns).toHaveProperty('action_token', TOKEN);
    expect(sent.apns).not.toHaveProperty('escalation_level');
    expect(sent.fcm).not.toHaveProperty('escalation_level');
  });

  it('a stored level that is not a whole number: no level', async () => {
    for (const level of [null, '2', -1]) expect((await send({ level })).apns).not.toHaveProperty('escalation_level');
  });

  it('no token (a recovery, a resolved incident): no level and the outbox is not read', async () => {
    for (const [world, d] of [
      [{}, delivery({ event: 'recovery' })],
      [{ status: 'resolved' }, delivery()],
    ] as const) {
      const sent = await send(world, d);
      expect(sent.apns).not.toHaveProperty('action_token');
      expect(sent.apns).not.toHaveProperty('escalation_level');
      expect(sent.outbox).toEqual([]);
    }
  });

  it('loadPageOrigin of a page without an incident reads nothing', async () => {
    const { query, statements } = fakeQuery(() => NOW);
    const roundInvalid: Delivery = {
      ...delivery(),
      event: 'round_invalid',
      subject: { type: 'round_invalid', checkId: OTHER, envId: INCIDENT.envId, roundAt: NOW, field: 'x' },
    };
    expect(await loadPageOrigin(query, ORG, roundInvalid)).toBeNull();
    expect(statements).toEqual([]);
  });
});
