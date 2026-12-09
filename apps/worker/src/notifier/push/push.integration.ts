// The push sender against the database of the slot (DOZOR_IT_SLOT): the action token row as dozor_app writes it (grants, foreign keys,
// share locks, RLS), the devices read through the member policy, and an invalid device removed in the scope of its member.
// The providers are fakes: nothing leaves the machine.
import { createHash } from 'node:crypto';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany } from '../../integration/support.ts';
import type { TakenRow } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import type { Delivery } from '../core/payload.ts';
import type { ApnsMessage, FcmMessage } from './payload.ts';
import type { ProviderResult } from './provider.ts';
import { ACK_TOKEN_TTL_MS, PushSender } from './sender.ts';

let app: App;

beforeAll(() => {
  app = appDatabase();
});

afterAll(async () => {
  await app.close();
});

const IOS_TOKEN = 'ab'.repeat(32);
const ANDROID_TOKEN = `fcm_${'z'.repeat(150)}`;

async function memberWithDevices(c: Company): Promise<{ userId: string; contactId: string; ios: string; android: string }> {
  const userId = uuidv7();
  const contactId = uuidv7();
  const ios = uuidv7();
  const android = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
    await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'push', 'devices', now())", [userId, contactId]);
    await query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true), ($1, $4, 'android', $5, false)", [
      userId,
      ios,
      IOS_TOKEN,
      android,
      ANDROID_TOKEN,
    ]);
  });
  return { userId, contactId, ios, android };
}

async function incident(c: Company): Promise<string> {
  const id = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, escalation_level, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
         'gateway down', now(), now() + interval '5 minutes', 0, '{}'::jsonb, now())`,
      [c.orgId, id, c.envId, uuidv7(), c.serviceId],
    );
  });
  return id;
}

function row(c: Company, payload: Delivery): TakenRow {
  return { orgId: c.orgId, id: '1', kind: 'notify', message: { kind: 'delivery', payload }, attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), dueAtMs: null, nowMs: Date.now() };
}

describe('push sender on the database', () => {
  it('stores the hash of a token bound to the incident and the member, and removes the device APNs refused', async () => {
    const c = await createCompany(app, 0);
    const m = await memberWithDevices(c);
    const incidentId = await incident(c);
    const apnsSent: ApnsMessage[] = [];
    const fcmSent: FcmMessage[] = [];
    const refused: ProviderResult = { kind: 'device_invalid', reason: 'apns.410_Unregistered' };
    const sender = new PushSender({
      app,
      logger: memoryLogger(),
      apns: {
        send: (_token, message) => {
          apnsSent.push(message);
          return Promise.resolve(refused);
        },
      },
      fcm: {
        send: (_token, message) => {
          fcmSent.push(message);
          return Promise.resolve({ kind: 'sent' });
        },
      },
    });
    const payload = {
      v: 1,
      source: 'delivery',
      parent: '1',
      key: 'k',
      channel: 'push',
      event: 'critical',
      subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'contact', userId: m.userId, contactId: m.contactId },
      cancelOnAck: false,
    } as unknown as Delivery;

    expect(await sender.handle(row(c, payload), new AbortController().signal)).toEqual({ kind: 'sent' });

    const token = fcmSent[0]?.data['action_token'] ?? '';
    expect(token).toMatch(/^dz_ack_/);
    expect((apnsSent[0]?.payload['dozor'] as Record<string, unknown>)['action_token']).toBe(token);
    const rows = await app.tenant(c.orgId, async ({ query }) =>
      query('SELECT incident_id, user_id, token_hash, actions, expires_at - created_at AS ttl, used_at FROM ack_tokens WHERE org_id = $1', [c.orgId]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ incident_id: incidentId, user_id: m.userId, actions: ['ACK', 'ESCALATE', 'SNOOZE'], used_at: null });
    expect(Buffer.from(rows[0]?.['token_hash'] as Uint8Array).equals(createHash('sha256').update(token).digest())).toBe(true);
    const ttl = rows[0]?.['ttl'] as { minutes?: number; hours?: number };
    expect((ttl.hours ?? 0) * 60 + (ttl.minutes ?? 0)).toBe(ACK_TOKEN_TTL_MS / 60_000);

    const devices = await app.tenant(c.orgId, async ({ query }) => query('SELECT id FROM devices WHERE user_id = $1 ORDER BY id', [m.userId]));
    expect(devices.map((d) => d['id'])).toEqual([m.android]);
  });

  it('a member who left gets nothing and no token', async () => {
    const c = await createCompany(app, 0);
    const m = await memberWithDevices(c);
    const incidentId = await incident(c);
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, m.userId]));
    const sender = new PushSender({ app, logger: memoryLogger(), apns: { send: () => Promise.resolve({ kind: 'sent' }) }, fcm: null });
    const payload = {
      v: 1,
      source: 'delivery',
      parent: '1',
      key: 'k',
      channel: 'push',
      event: 'critical',
      subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'contact', userId: m.userId, contactId: m.contactId },
      cancelOnAck: false,
    } as unknown as Delivery;
    expect(await sender.handle(row(c, payload), new AbortController().signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    const tokens = await app.tenant(c.orgId, async ({ query }) => query('SELECT id FROM ack_tokens WHERE org_id = $1', [c.orgId]));
    expect(tokens).toEqual([]);
  });
});
