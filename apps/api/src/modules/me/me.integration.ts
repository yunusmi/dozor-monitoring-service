// POST /me/devices and the mail of POST /me/password on the real database of a slot (test/vitest.integration.config.ts of the API).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@dozor/database/client';
import { appDatabase } from '../../../test/support.ts';
import { type ApiDatabase, ApiError } from '../../app/index.ts';
import { call, PASSWORD, SETTINGS, settle, signedUp, startAuthApi, type TestAuthApi, waitForMail } from '../auth/integration-support.ts';
import { type AuthMailGate, HOUR_MS } from '../auth/mail-gate.ts';
import type { PasswordChangeLimits } from '../auth/settings.ts';
import { MAIL_GATE } from '../auth/tokens.ts';
import { PasswordChangeWindows } from './me.controller.ts';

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
let key = 0;
const nextKey = (): string => {
  key += 1;
  return `it-device-${Date.now()}-${key}`;
};
const register = (cookie: string, body: unknown, idempotencyKey = nextKey()) =>
  call(api, '/api/v1/me/devices', { method: 'POST', body, cookie, headers: { 'idempotency-key': idempotencyKey } });
/** A fresh token of the platform, unique in the slot. */
let serial = 0;
const freshAndroid = (): string => {
  serial += 1;
  return `fcm_${Date.now()}_${serial}:APA91b-`.padEnd(80, 'y');
};
const freshIos = (): string => {
  serial += 1;
  return `${Date.now().toString(16)}${serial.toString(16).padStart(6, '0')}`.padEnd(64, 'c');
};
const rowsOf = (userId: string) => database.user(userId, (scope) => scope.query('SELECT id, critical_allowed, push_token FROM devices WHERE user_id = $1', [userId]));
/** The query of the worker for the devices of a person paged (apps/worker/src/notifier/push/sender.ts loadDevices). */
const pagedDevices = (userId: string) =>
  database.user(userId, (scope) =>
    scope.query(`SELECT id, platform, push_token FROM devices WHERE user_id = $1 AND platform IN ('ios', 'android') ORDER BY created_at DESC, id DESC LIMIT 20`, [userId]),
  );
const auditOf = (userId: string) =>
  database.user(userId, ({ models, transaction }) =>
    models.AccountAuditLog.findAll({ where: { userId, action: 'me.devices.register' }, order: [['at', 'ASC'], ['id', 'ASC']], transaction }),
  );
const claimsOf = (userId: string) => database.user(userId, (scope) => scope.query('SELECT count(*)::int AS n FROM device_claims'));
/** A value of the `after` part of an audit diff. */
const afterValue = (diff: unknown, name: string): unknown => {
  const after: unknown = typeof diff === 'object' && diff !== null ? Reflect.get(diff, 'after') : undefined;
  return typeof after === 'object' && after !== null ? Reflect.get(after, name) : undefined;
};
/** A row written past the API, as rows of before T-314 could be: two accounts with the same token. */
const plantDevice = (userId: string, platform: string, token: string) =>
  database.user(userId, (scope) =>
    scope.query('INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, $3, $4, false)', [userId, uuidv7(), platform, token]),
  );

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
    const audit = await auditOf(userId);
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit.map((a) => a.diff))).not.toContain(IOS);
    expect(audit.every((a) => a.objectType === 'device' && a.objectId === first.body['id'])).toBe(true);
    expect(api.logs.join('\n')).not.toContain(IOS);
    expect(await claimsOf(userId)).toEqual([{ n: 0 }]);
  });

  it('refuses a token that is malformed for its platform and a platform change of a token', async () => {
    const { cookie } = await signedUp(api);
    const bad = await register(cookie, { platform: 'ios', push_token: 'not-hex-at-all-zzzz', critical_allowed: false });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.field).toBe('body.push_token');
    expect((await register(cookie, { platform: 'android', push_token: 'short', critical_allowed: false })).status).toBe(400);
    const token = freshAndroid();
    await register(cookie, { platform: 'android', push_token: token, critical_allowed: false });
    const other = await register(cookie, { platform: 'web', push_token: token, critical_allowed: false });
    expect(other.status).toBe(409);
  });

  it('a new row takes last_seen_at from the request clock, like the update', async () => {
    const { cookie } = await signedUp(api);
    // An hour ahead of the database: now() of the database would be an hour off.
    api.advance(3_600_000);
    const before = api.now();
    const answer = await register(cookie, { platform: 'ios', push_token: freshIos(), critical_allowed: false });
    expect(answer.status).toBeLessThan(300);
    const seen = Date.parse(String(answer.body['last_seen_at']));
    expect(seen).toBeGreaterThanOrEqual(before);
    expect(seen).toBeLessThanOrEqual(api.now());
  });

  it('keeps the 20 newest devices of a person: the oldest go, and the registration that drops one audits it', async () => {
    const { cookie, userId } = await signedUp(api);
    const tokens = Array.from({ length: 22 }, (_, i) => `${i.toString(16).padStart(2, '0')}${userId.replaceAll('-', '').slice(0, 30)}`.padEnd(40, 'd'));
    for (const token of tokens) {
      // A second apart, so "newest" is not decided by ties.
      api.advance(1_000);
      expect((await register(cookie, { platform: 'ios', push_token: token, critical_allowed: false })).status).toBeLessThan(300);
    }
    const kept = (await rowsOf(userId)).map((row) => row['push_token']);
    expect(kept.sort()).toEqual(tokens.slice(2).sort());
    const audit = await auditOf(userId);
    expect(audit).toHaveLength(22);
    // The 21st and the 22nd registration dropped one row each, the first 20 none.
    expect(audit.map((row) => afterValue(row.diff, 'dropped_old'))).toEqual([...Array.from({ length: 20 }, () => undefined), 1, 1]);
  });

  it('an Idempotency-Key replay gives the same answer and writes no second row or audit', async () => {
    const { cookie, userId } = await signedUp(api);
    const idempotencyKey = nextKey();
    const body = { platform: 'android', push_token: freshAndroid(), critical_allowed: true };
    const first = await register(cookie, body, idempotencyKey);
    api.advance(5_000);
    const again = await register(cookie, body, idempotencyKey);
    expect(first.status).toBeLessThan(300);
    expect(again.status).toBe(first.status);
    expect(again.body).toEqual(first.body);
    expect(await rowsOf(userId)).toHaveLength(1);
    expect(await auditOf(userId)).toHaveLength(1);
  });

  it('two registrations of one person at the cap run one after the other: never more than 20 rows', async () => {
    const { cookie, userId } = await signedUp(api);
    for (let i = 0; i < 20; i += 1) await register(cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false });
    for (let round = 0; round < 6; round += 1) {
      const answers = await Promise.all([0, 1, 2].map(() => register(cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false })));
      expect(answers.map((a) => a.status < 300)).toEqual([true, true, true]);
      expect(await rowsOf(userId)).toHaveLength(20);
    }
  });
});

describe('POST /me/devices: the token belongs to the account that registered it last (T-314)', () => {
  it('A registers X, B registers X: A has no row left, pages to A no longer reach the phone, B learns nothing', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const token = freshAndroid();
    const ra = await register(a.cookie, { platform: 'android', push_token: token, critical_allowed: true });
    expect(ra.status).toBeLessThan(300);
    expect(await pagedDevices(a.userId)).toHaveLength(1);
    // A signs out on the phone: that alone leaves the device of A (no unregistration, Q-116(4) is open), pages would still reach it.
    expect((await call(api, '/api/v1/auth/logout', { method: 'POST', cookie: a.cookie })).status).toBe(204);
    expect(await pagedDevices(a.userId)).toHaveLength(1);
    // B signs in on the same phone and registers the same token.
    const rb = await register(b.cookie, { platform: 'android', push_token: token, critical_allowed: false });
    expect(rb.status).toBeLessThan(300);
    expect(rb.body['id']).not.toBe(ra.body['id']);

    expect(await rowsOf(a.userId)).toEqual([]);
    expect(await pagedDevices(a.userId)).toEqual([]);
    const own = await pagedDevices(b.userId);
    expect(own.map((row) => row['push_token'])).toEqual([token]);

    // The answer of a token nobody held has the same status and the same keys.
    const control = await register(b.cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false });
    expect(rb.status).toBe(control.status);
    expect(Object.keys(rb.body).sort()).toEqual(Object.keys(control.body).sort());
    expect(JSON.stringify(rb.body)).not.toContain(a.userId);

    // One audit row of B with a count, no token and no id of A; nothing written into A's audit by B.
    const auditB = await auditOf(b.userId);
    const claim = auditB.find((row) => row.objectId === rb.body['id']);
    expect(afterValue(claim?.diff, 'claimed_from_accounts')).toBe(1);
    const controlAudit = auditB.find((row) => row.objectId === control.body['id']);
    expect(controlAudit).toBeDefined();
    expect(afterValue(controlAudit?.diff, 'claimed_from_accounts')).toBeUndefined();
    expect(JSON.stringify(auditB.map((row) => row.diff))).not.toContain(token);
    expect(JSON.stringify(auditB.map((row) => row.diff))).not.toContain(a.userId);
    expect(await auditOf(a.userId)).toHaveLength(1);
    expect(api.logs.join('\n')).not.toContain(token);

    // The claims are gone with the transactions.
    expect(await claimsOf(a.userId)).toEqual([{ n: 0 }]);
    expect(await claimsOf(b.userId)).toEqual([{ n: 0 }]);
  });

  it('only that exact token moves: the other devices of A stay, and A can take the token back', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const shared = freshIos();
    const kept = freshIos();
    await register(a.cookie, { platform: 'ios', push_token: shared, critical_allowed: true });
    await register(a.cookie, { platform: 'ios', push_token: kept, critical_allowed: true });
    await register(b.cookie, { platform: 'ios', push_token: shared, critical_allowed: false });
    expect((await rowsOf(a.userId)).map((row) => row['push_token'])).toEqual([kept]);
    // A signs in again on the phone: the token comes back, B has no row of it any more.
    const back = await register(a.cookie, { platform: 'ios', push_token: shared, critical_allowed: true });
    expect(back.status).toBeLessThan(300);
    expect((await rowsOf(a.userId)).map((row) => row['push_token']).sort()).toEqual([kept, shared].sort());
    expect(await rowsOf(b.userId)).toEqual([]);
  });

  it('the token moves from several accounts at once (rows of before T-314), also across platforms', async () => {
    const owners = [await signedUp(api), await signedUp(api), await signedUp(api)];
    const last = await signedUp(api);
    const token = freshAndroid();
    for (const owner of owners) await plantDevice(owner.userId, 'android', token);
    // Another platform of the same token is no conflict with other accounts' rows: they are not the caller's.
    const answer = await register(last.cookie, { platform: 'web', push_token: token, critical_allowed: false });
    expect(answer.status).toBeLessThan(300);
    for (const owner of owners) expect(await rowsOf(owner.userId)).toEqual([]);
    const claim = (await auditOf(last.userId)).find((row) => row.objectId === answer.body['id']);
    expect(afterValue(claim?.diff, 'claimed_from_accounts')).toBe(3);
  });

  it('a refused registration moves nothing (the deletion is rolled back with it)', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const token = freshAndroid();
    // Rows of before T-314: A and B both hold the token, B on another platform.
    await plantDevice(a.userId, 'android', token);
    await plantDevice(b.userId, 'web', token);
    const refused = await register(b.cookie, { platform: 'android', push_token: token, critical_allowed: false });
    expect(refused.status).toBe(409);
    expect((await rowsOf(a.userId)).map((row) => row['push_token'])).toEqual([token]);
    expect((await rowsOf(b.userId)).map((row) => row['push_token'])).toEqual([token]);
    expect(await auditOf(b.userId)).toEqual([]);
    expect(await claimsOf(b.userId)).toEqual([{ n: 0 }]);
    // The same token on its own platform moves it.
    expect((await register(b.cookie, { platform: 'web', push_token: token, critical_allowed: false })).status).toBeLessThan(300);
    expect(await rowsOf(a.userId)).toEqual([]);
  });

  it('two accounts registering the same token at the same time: exactly one keeps it', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    for (let round = 0; round < 8; round += 1) {
      const token = freshAndroid();
      const answers = await Promise.all([a, b].map((who) => register(who.cookie, { platform: 'android', push_token: token, critical_allowed: false })));
      expect(answers.every((answer) => answer.status < 300)).toBe(true);
      const holders = [...(await rowsOf(a.userId)), ...(await rowsOf(b.userId))].filter((row) => row['push_token'] === token);
      expect(holders).toHaveLength(1);
    }
  });
});

describe('GET /me/devices and DELETE /me/devices/{id} (T-392)', () => {
  const list = (cookie: string) => call(api, '/api/v1/me/devices', { cookie });
  const remove = (cookie: string, id: string) => call(api, `/api/v1/me/devices/${id}`, { method: 'DELETE', cookie });
  const itemsOf = (answer: { body: unknown }): Record<string, unknown>[] => (Array.isArray(answer.body) ? (answer.body as Record<string, unknown>[]) : []);
  const deleteAudit = (userId: string) =>
    database.user(userId, ({ models, transaction }) => models.AccountAuditLog.findAll({ where: { userId, action: 'me.devices.delete' }, transaction }));

  it('lists only the own devices, the last seen first, without a token', async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const android = freshAndroid();
    const ios = freshIos();
    const first = await register(a.cookie, { platform: 'android', push_token: android, critical_allowed: false });
    const second = await register(a.cookie, { platform: 'ios', push_token: ios, critical_allowed: true });
    await register(b.cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: true });
    let answer = await list(a.cookie);
    expect(answer.status).toBe(200);
    expect(itemsOf(answer).map((d) => d['id'])).toEqual([second.body['id'], first.body['id']]);
    expect(itemsOf(answer)[0]).toEqual({ id: second.body['id'], platform: 'ios', critical_allowed: true, last_seen_at: second.body['last_seen_at'] });
    expect(JSON.stringify(answer.body)).not.toContain(android);
    expect(JSON.stringify(answer.body)).not.toContain(ios);
    // the android phone comes back (a new registration of the same token): it is the last seen now
    await register(a.cookie, { platform: 'android', push_token: android, critical_allowed: false });
    answer = await list(a.cookie);
    expect(itemsOf(answer).map((d) => d['id'])).toEqual([first.body['id'], second.body['id']]);
    expect(itemsOf(await list(b.cookie))).toHaveLength(1);
    expect(api.logs.join('\n')).not.toContain(android);
  });

  it('a person without devices gets an empty list; without a session nothing', async () => {
    const { cookie } = await signedUp(api);
    const answer = await list(cookie);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual([]);
    expect((await call(api, '/api/v1/me/devices')).status).toBe(401);
  });

  it('removes an own device: pushes stop reaching it, the removal is audited without the token, a second removal is 404', async () => {
    const { cookie, userId } = await signedUp(api);
    const token = freshIos();
    const kept = await register(cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false });
    const gone = await register(cookie, { platform: 'ios', push_token: token, critical_allowed: true });
    const id = String(gone.body['id']);
    const answer = await remove(cookie, id);
    expect(answer.status).toBe(204);
    expect(itemsOf(await list(cookie)).map((d) => d['id'])).toEqual([kept.body['id']]);
    expect((await pagedDevices(userId)).map((d) => d['id'])).toEqual([kept.body['id']]);
    const audit = await deleteAudit(userId);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.objectType).toBe('device');
    expect(audit[0]?.objectId).toBe(id);
    expect(JSON.stringify(audit[0]?.diff)).toContain('"critical_allowed":true');
    expect(JSON.stringify(audit[0]?.diff)).not.toContain(token);
    expect(api.logs.join('\n')).not.toContain(token);
    const again = await remove(cookie, id);
    expect(again.status).toBe(404);
    expect(await deleteAudit(userId)).toHaveLength(1);
  });

  it('the device id is read in any letter case', async () => {
    const { cookie } = await signedUp(api);
    const device = await register(cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false });
    expect((await remove(cookie, String(device.body['id']).toUpperCase())).status).toBe(204);
    expect(itemsOf(await list(cookie))).toEqual([]);
  });

  it("another person's device is the same 404 as a missing one, and stays", async () => {
    const a = await signedUp(api);
    const b = await signedUp(api);
    const device = await register(b.cookie, { platform: 'android', push_token: freshAndroid(), critical_allowed: false });
    const answer = await remove(a.cookie, String(device.body['id']));
    expect(answer.status).toBe(404);
    expect((await remove(a.cookie, uuidv7())).status).toBe(404);
    expect(answer.body).toEqual((await remove(a.cookie, uuidv7())).body);
    expect(itemsOf(await list(b.cookie)).map((d) => d['id'])).toEqual([device.body['id']]);
    expect(await deleteAudit(a.userId)).toHaveLength(0);
  });

  it('refuses an id that is not a uuid before any statement', async () => {
    const { cookie, userId } = await signedUp(api);
    const answer = await remove(cookie, 'not-a-uuid');
    expect(answer.status).toBe(400);
    expect(await deleteAudit(userId)).toHaveLength(0);
  });

  it('a removed phone that registers again gets a new row', async () => {
    const { cookie } = await signedUp(api);
    const token = freshAndroid();
    const first = await register(cookie, { platform: 'android', push_token: token, critical_allowed: false });
    expect((await remove(cookie, String(first.body['id']))).status).toBe(204);
    const second = await register(cookie, { platform: 'android', push_token: token, critical_allowed: true });
    expect(second.status).toBeLessThan(300);
    expect(second.body['id']).not.toBe(first.body['id']);
    expect(itemsOf(await list(cookie)).map((d) => d['id'])).toEqual([second.body['id']]);
  });
});

describe('POST /me/password: the password_changed letter (T-447)', () => {
  const gate = (): AuthMailGate => api.app.get<AuthMailGate>(MAIL_GATE, { strict: false });
  const change = (cookie: string, current: string) =>
    call(api, '/api/v1/me/password', { method: 'POST', body: { current_password: current, password: 'a brand new long password' }, cookie });

  it('goes through the account lane of the mail gate, outside the per-account caps, and arrives', async () => {
    const { email, cookie } = await signedUp(api);
    await settle();
    const send = vi.spyOn(gate(), 'send');
    const admit = vi.spyOn(gate(), 'admit');
    try {
      const before = api.mails.length;
      expect((await change(cookie, PASSWORD)).status).toBe(204);
      const letter = await waitForMail(api, email, 'password_changed', before);
      const mine = send.mock.calls.filter(([, mail]) => mail.to === email);
      expect(mine).toEqual([['account', letter]]);
      expect(admit).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      admit.mockRestore();
    }
  });

  it('a wrong current password sends nothing', async () => {
    const { email, cookie } = await signedUp(api);
    await settle();
    const send = vi.spyOn(gate(), 'send');
    try {
      const before = api.mails.length;
      expect((await change(cookie, 'not the current password')).body.error?.code).toBe('invalid_credentials');
      await settle();
      expect(send.mock.calls.filter(([, mail]) => mail.to === email)).toEqual([]);
      expect(api.mails.slice(before).filter((mail) => mail.to === email)).toEqual([]);
    } finally {
      send.mockRestore();
    }
  });
});

describe('POST /me/password: successful changes are limited per account and per client (T-448)', () => {
  /** An API of its own with small windows; 127.0.0.1 is a trusted proxy, so a test names its client in X-Forwarded-For. */
  async function limited(passwordChanges: PasswordChangeLimits): Promise<TestAuthApi> {
    return startAuthApi(database, { settings: { ...SETTINGS, passwordChanges }, trustedProxies: ['127.0.0.1'] });
  }
  const change = (target: TestAuthApi, cookie: string, current: string, next: string, client: string) =>
    call(target, '/api/v1/me/password', { method: 'POST', body: { current_password: current, password: next }, cookie, headers: { 'x-forwarded-for': client } });
  const lettersTo = (target: TestAuthApi, email: string): number => target.mails.filter((mail) => mail.to === email && mail.kind === 'password_changed').length;
  const failedTries = async (userId: string): Promise<unknown> => {
    const [row] = await database.user(userId, (scope) => scope.query('SELECT failed_password_attempts FROM user_credentials WHERE user_id = $1', [userId]));
    return row?.['failed_password_attempts'];
  };
  const changeAudits = (userId: string) =>
    database.user(userId, ({ models, transaction }) => models.AccountAuditLog.findAll({ where: { userId, action: 'me.password.change' }, transaction }));
  const retryAfter = (headers: Headers): number => Number(headers.get('retry-after'));

  it('beyond N per account: 429 with Retry-After before the password is checked or counted; every change sent its letter', async () => {
    const target = await limited({ perAccountPerHour: 2, perClientPerHour: 100 });
    try {
      const { email, cookie, userId } = await signedUp(target);
      await settle();
      expect((await change(target, cookie, PASSWORD, 'first new long password', '203.0.113.10')).status).toBe(204);
      expect((await change(target, cookie, 'first new long password', 'second new long password', '203.0.113.11')).status).toBe(204);
      await settle();
      expect(lettersTo(target, email)).toBe(2);
      const tries = await failedTries(userId);

      const refused = await change(target, cookie, 'second new long password', 'third new long password', '203.0.113.12');
      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe('rate_limited');
      expect(retryAfter(refused.headers)).toBeGreaterThan(3_500);
      expect(retryAfter(refused.headers)).toBeLessThanOrEqual(3_600);
      // A wrong current password is the same 429: nothing is checked, and the try is not counted.
      const wrong = await change(target, cookie, 'not the current password', 'third new long password', '203.0.113.12');
      expect(wrong.status).toBe(429);
      expect(await failedTries(userId)).toBe(tries);
      await settle();
      expect(lettersTo(target, email)).toBe(2);
      expect(await changeAudits(userId)).toHaveLength(2);

      // The refused change changed nothing: after the hour the second password is still the current one, and its change is told.
      target.advance(HOUR_MS);
      expect((await change(target, cookie, 'second new long password', 'third new long password', '203.0.113.12')).status).toBe(204);
      await settle();
      expect(lettersTo(target, email)).toBe(3);
    } finally {
      await target.close();
    }
  });

  it('beyond N per client across accounts: 429; another client is not affected', async () => {
    const target = await limited({ perAccountPerHour: 100, perClientPerHour: 2 });
    try {
      const a = await signedUp(target);
      const b = await signedUp(target);
      const c = await signedUp(target);
      expect((await change(target, a.cookie, PASSWORD, 'first new long password', '203.0.113.20')).status).toBe(204);
      expect((await change(target, b.cookie, PASSWORD, 'first new long password', '203.0.113.20')).status).toBe(204);
      const refused = await change(target, c.cookie, PASSWORD, 'first new long password', '203.0.113.20');
      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe('rate_limited');
      expect(refused.headers.get('retry-after')).not.toBeNull();
      expect((await change(target, c.cookie, PASSWORD, 'first new long password', '203.0.113.21')).status).toBe(204);
      await settle();
      expect([a, b, c].map(({ email }) => lettersTo(target, email))).toEqual([1, 1, 1]);
    } finally {
      await target.close();
    }
  });

  it('changes running at once at the edge of the window: at most N take effect, the refused ones are rolled back and send nothing', async () => {
    const target = await limited({ perAccountPerHour: 2, perClientPerHour: 100 });
    try {
      const { email, cookie, userId } = await signedUp(target);
      await settle();
      const answers = await Promise.all(
        [1, 2, 3, 4].map((n) => change(target, cookie, PASSWORD, `parallel new long password ${n}`, `203.0.113.${30 + n}`)),
      );
      const changed = answers.filter((answer) => answer.status === 204).length;
      // All four read the old hash long before the first commit (that waits for two argon2 runs), so all four pass the look before the
      // work (nothing is counted yet) and are checked: a 429 here can only come from the count at the end, which rolled its change back.
      expect(changed).toBe(2);
      expect(answers.filter((answer) => answer.status === 429 && answer.body.error?.code === 'rate_limited')).toHaveLength(2);
      await settle();
      expect(lettersTo(target, email)).toBe(changed);
      expect(await changeAudits(userId)).toHaveLength(changed);
    } finally {
      await target.close();
    }
  });

  it('T-450: a change refused by the count at the end costs no password try; a wrong current password still does', async () => {
    const target = await limited({ perAccountPerHour: 5, perClientPerHour: 100 });
    // The count refuses as when another change took the last place of the window between the look before the work and the count.
    const count = vi.spyOn(PasswordChangeWindows.prototype, 'count').mockImplementationOnce(() => {
      throw new ApiError('rate_limited', 'too many password changes, try again later', { headers: { 'retry-after': '60' } });
    });
    try {
      const { email, cookie, userId } = await signedUp(target);
      await settle();
      expect((await change(target, cookie, 'not the current password', 'first new long password', '203.0.113.40')).body.error?.code).toBe('invalid_credentials');
      expect(await failedTries(userId)).toBe(1);

      const refused = await change(target, cookie, PASSWORD, 'first new long password', '203.0.113.40');
      expect(refused.status).toBe(429);
      expect(count).toHaveBeenCalledTimes(1);
      // The right password gave the try back, as a change does: the counter starts again (it was 2 before T-450).
      expect(await failedTries(userId)).toBe(0);
      await settle();
      expect(lettersTo(target, email)).toBe(0);
      expect(await changeAudits(userId)).toHaveLength(0);

      // Nothing changed: the old password is still the current one.
      expect((await change(target, cookie, PASSWORD, 'first new long password', '203.0.113.40')).status).toBe(204);
      expect(await failedTries(userId)).toBe(0);
    } finally {
      count.mockRestore();
      await target.close();
    }
  });

  it('T-450: a right current password with a refused new one (password_weak) costs no password try either', async () => {
    const target = await limited({ perAccountPerHour: 5, perClientPerHour: 100 });
    try {
      const { cookie, userId } = await signedUp(target);
      expect((await change(target, cookie, 'not the current password', 'first new long password', '203.0.113.41')).body.error?.code).toBe('invalid_credentials');
      expect(await failedTries(userId)).toBe(1);
      const weak = await change(target, cookie, PASSWORD, 'aaaaaaaaaaaa', '203.0.113.41');
      expect(weak.body.error?.code).toBe('password_weak');
      expect(await failedTries(userId)).toBe(0);
      // A weak password is no change: the window of the account is untouched (5 changes still go through).
      for (let n = 1; n <= 5; n += 1) {
        const current = n === 1 ? PASSWORD : `new long password number ${n - 1}`;
        expect((await change(target, cookie, current, `new long password number ${n}`, '203.0.113.41')).status).toBe(204);
      }
    } finally {
      await target.close();
    }
  });
});
