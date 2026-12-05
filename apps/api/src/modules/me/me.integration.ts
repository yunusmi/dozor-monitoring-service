// POST /me/devices on the real database of a slot (test/vitest.integration.config.ts of the API).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { call, signedUp, startAuthApi, type TestAuthApi } from '../auth/integration-support.ts';

let database: ApiDatabase;
let api: TestAuthApi;

beforeAll(async () => {
  database = appDatabase();
  api = await startAuthApi(database);
});

afterAll(async () => {
  await api.close();
  await database.close();
});

const IOS = 'ab'.repeat(32);
const ANDROID = 'fcm_token:APA91b-'.padEnd(60, 'x');
let key = 0;
const register = (cookie: string, body: unknown) => {
  key += 1;
  return call(api, '/api/v1/me/devices', { method: 'POST', body, cookie, headers: { 'idempotency-key': `it-device-${Date.now()}-${key}` } });
};
const rowsOf = (userId: string) => database.user(userId, (scope) => scope.query('SELECT id, critical_allowed FROM devices WHERE user_id = $1', [userId]));

describe('POST /me/devices', () => {
  it('registers, then upserts per (user, token) without echoing the token', async () => {
    const { cookie, userId } = await signedUp(api);
    const first = await register(cookie, { platform: 'ios', push_token: IOS, critical_allowed: false });
    expect(first.status).toBeLessThan(300);
    expect(Object.keys(first.body).sort()).toEqual(['critical_allowed', 'id', 'last_seen_at', 'platform']);
    expect(JSON.stringify(first.body)).not.toContain(IOS);
    const second = await register(cookie, { platform: 'ios', push_token: IOS, critical_allowed: true });
    expect(second.body['id']).toBe(first.body['id']);
    expect(second.body['critical_allowed']).toBe(true);
    const rows = await rowsOf(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['critical_allowed']).toBe(true);
    const audit = await database.user(userId, ({ models, transaction }) => models.AccountAuditLog.findAll({ where: { userId, action: 'me.devices.register' }, transaction }));
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit.map((a) => a.diff))).not.toContain(IOS);
    expect(audit.every((a) => a.objectType === 'device' && a.objectId === first.body['id'])).toBe(true);
    expect(api.logs.join('\n')).not.toContain(IOS);
  });

  it('another account with the same token gets a row of its own; the first one is not touched', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const ra = await register(a.cookie, { platform: 'android', push_token: ANDROID, critical_allowed: true });
    const rb = await register(b.cookie, { platform: 'android', push_token: ANDROID, critical_allowed: false });
    expect(ra.status).toBeLessThan(300);
    expect(rb.status).toBeLessThan(300);
    expect(rb.body['id']).not.toBe(ra.body['id']);
    const rowsA = await rowsOf(a.userId);
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]?.['critical_allowed']).toBe(true);
    expect(await rowsOf(b.userId)).toHaveLength(1);
  });

  it('refuses a token that is malformed for its platform and a platform change of a token', async () => {
    const { cookie } = await signedUp(api);
    const bad = await register(cookie, { platform: 'ios', push_token: 'not-hex-at-all-zzzz', critical_allowed: false });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.field).toBe('body.push_token');
    expect((await register(cookie, { platform: 'android', push_token: 'short', critical_allowed: false })).status).toBe(400);
    await register(cookie, { platform: 'android', push_token: ANDROID, critical_allowed: false });
    const other = await register(cookie, { platform: 'web', push_token: ANDROID, critical_allowed: false });
    expect(other.status).toBe(409);
  });

  it('keeps at most 20 devices of a person (the oldest go)', async () => {
    const { cookie, userId } = await signedUp(api);
    for (let i = 0; i < 22; i += 1) await register(cookie, { platform: 'ios', push_token: i.toString(16).padStart(2, '0').repeat(10), critical_allowed: false });
    expect(await rowsOf(userId)).toHaveLength(20);
  });
});
