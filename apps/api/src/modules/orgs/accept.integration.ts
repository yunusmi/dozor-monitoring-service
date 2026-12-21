// T-254: an invite to an address whose account was never confirmed (a sign-up by whoever typed the address). The link proves the
// mailbox (T-030 rules): the invitee takes the account over and nothing of the sign-up survives; only a confirmed address answers 409,
// and an unconfirmed address answers exactly like one without an account. The real sign-in with the orgs module on its services.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { PasswordHasher } from '@dozor/crypto/password';
import { issueToken } from '@dozor/crypto/tokens';
import { enrolTotp } from '@dozor/crypto/totp';
import { fromEnvScope } from '@dozor/database/models/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { SETTINGS } from '../auth/integration-support.ts';
import { replaceBackupCodes } from '../auth/mfa.ts';
import { defineAuthModules } from '../auth/module.ts';
import { hashPassword, verifyPassword } from '../auth/passwords.ts';
import { SessionService } from '../auth/sessions.ts';
import type { LoginThrottle } from '../auth/throttle.ts';
import { TOTP } from '../auth/settings.ts';
import { PASSWORD_HASHER } from '../auth/tokens.ts';
import { ACCEPT_THROTTLE } from './accept.controller.ts';
import { defineOrgsModule } from './module.ts';

const PASSWORD = 'correct horse battery staple';
const SQUATTER_PASSWORD = 'the squatter typed this one';
/** Long enough for the contract, refused by the handler (password_weak). */
const WEAK = 'password1234';

let db: ApiDatabase;
let api: INestApplication;
let base = '';
/** The users whose sessions ended, after the COMMIT of the request (SESSION_EVENTS). */
const ended: string[] = [];

beforeAll(async () => {
  db = appDatabase();
  const auth = defineAuthModules({ settings: SETTINGS, mailer: { send: () => undefined }, sessionEvents: { sessionEnded: (hook, userId) => hook.afterCommit(() => void ended.push(userId)) } });
  api = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [auth.auth, { name: 'orgs', module: defineOrgsModule(auth.core, { delivery: { deliver: () => Promise.resolve() }, previewEmail: 'full', mfaSwitch: 'own_second_factor' }) }],
    trustedProxies: ['127.0.0.1'],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await api.listen(0, '127.0.0.1');
  base = (await api.getUrl()).replace('[::1]', '127.0.0.1');
});
afterAll(async () => {
  await api.close();
  await db.close();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly cookies: string[];
}

async function post(path: string, body: unknown, init: { cookie?: string; client?: string } = {}): Promise<Answer> {
  // The refused tries of these tests come from one address: forgotten before each call (the lock itself is in orgs.test.ts).
  api.get<LoginThrottle>(ACCEPT_THROTTLE).succeed('invite-accept:127.0.0.1');
  const headers: Record<string, string> = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': randomUUID() };
  if (init.cookie !== undefined) headers['cookie'] = init.cookie;
  if (init.client !== undefined) headers['x-dozor-client'] = init.client;
  const response = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>), cookies: response.headers.getSetCookie() };
}

const acceptCall = (token: string, body: unknown, init: { cookie?: string; client?: string } = {}): Promise<Answer> =>
  post(`/invites/${encodeURIComponent(token)}/accept`, body, init);

const email = (): string => `${randomUUID().slice(0, 8)}@example.invalid`;

/** A company with its owner, and an invite of the owner to `address` as viewer; the token of the link. */
async function companyInviting(address: string): Promise<{ company: Company; owner: Person; token: string; inviteId: string }> {
  const owner = await createPerson(db);
  const company = await createCompany(db, owner);
  const { token, inviteId } = await inviteTo(company, owner, address);
  return { company, owner, token, inviteId };
}

async function inviteTo(company: Company, owner: Person, address: string): Promise<{ token: string; inviteId: string }> {
  const issued = issueToken('invite');
  const row = await db.tenant(company.orgId, { userId: owner.userId }, ({ models, transaction }) =>
    models.Invite.create(
      { orgId: company.orgId, email: address, role: 'viewer', ...fromEnvScope(null), invitedBy: owner.userId, tokenHash: issued.hash, expiresAt: new Date(Date.now() + 86_400_000) },
      { transaction },
    ),
  );
  return { token: issued.token.expose(), inviteId: row.id };
}

/**
 * What an unconfirmed sign-up leaves (POST /auth/signup with someone else's address): the account, its password, a reset link. Beyond
 * that what no path gives an unconfirmed account today, but the takeover must end anyway: a pairing code, an OAuth identity, a second
 * factor with backup codes, a push device, a contact, a live web session and app session.
 */
async function squatted(): Promise<Person & { cookie: string; resetId: string; pairingId: string }> {
  const person = await createPerson(db);
  const passwordHash = await hashPassword(api.get<PasswordHasher>(PASSWORD_HASHER), SQUATTER_PASSWORD);
  const keyring = parseKeyring(KEY);
  const totp = enrolTotp(keyring, { userId: person.userId, issuer: TOTP.issuer, accountName: person.email, digits: TOTP.digits, periodSeconds: TOTP.periodSeconds });
  const ids = await db.user(person.userId, async (scope) => {
    const { models, transaction } = scope;
    await models.UserCredential.create({ userId: person.userId, passwordHash, passwordChangedAt: new Date(), totpSecretEnc: totp.envelope, totpEnabledAt: new Date() }, { transaction });
    await replaceBackupCodes(scope, keyring);
    await scope.query('INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, $3, $4, $5)', [person.userId, randomUUID(), 'ios', `push-${randomUUID()}`, true]);
    await scope.query('INSERT INTO user_contacts (user_id, id, type, value) VALUES ($1, $2, $3, $4)', [person.userId, randomUUID(), 'telegram', '12345']);
    const reset = await models.PasswordResetToken.create({ userId: person.userId, tokenHash: issueToken('passwordReset').hash, expiresAt: new Date(Date.now() + 3_600_000) }, { transaction });
    const pairing = await models.PairingCode.create({ userId: person.userId, tokenHash: issueToken('pairing').hash, expiresAt: new Date(Date.now() + 3_600_000) }, { transaction });
    await models.UserIdentity.create({ userId: person.userId, provider: 'github', subject: randomUUID() }, { transaction });
    return { resetId: reset.id, pairingId: pairing.id };
  });
  const sessions = api.get(SessionService);
  const web = await db.user(person.userId, (scope) => sessions.start(scope, { userId: person.userId, client: 'web', remember: false, ip: null, userAgent: null, device: null, now: new Date() }));
  await db.user(person.userId, (scope) => sessions.start(scope, { userId: person.userId, client: 'ios', remember: false, ip: null, userAgent: null, device: null, now: new Date() }));
  if (web.cookie === null) throw new Error('no web session');
  return { ...person, cookie: `dozor_session=${web.cookie.value}`, ...ids };
}

const roleOf = (company: Company, userId: string): Promise<string | null> =>
  db.tenant(company.orgId, async ({ models, transaction }) => (await models.Membership.findOne({ where: { userId }, transaction }))?.role ?? null);

/** The state of the account as the database has it. */
const countOf = async (rows: Promise<Record<string, unknown>[]>): Promise<number> => Number((await rows)[0]?.['n']);
const accountOf = (userId: string) =>
  db.user(userId, async ({ models, transaction, query }) => ({
    backupCodes: await models.BackupCode.count({ where: { userId }, transaction }),
    devices: await countOf(query('SELECT count(*)::int AS n FROM devices WHERE user_id = $1', [userId])),
    contacts: await countOf(query('SELECT count(*)::int AS n FROM user_contacts WHERE user_id = $1', [userId])),
    user: await models.User.findOne({ where: { id: userId }, transaction }),
    credentials: await models.UserCredential.findOne({ where: { userId }, transaction }),
    liveSessions: await models.Session.count({ where: { userId, revokedAt: null }, transaction }),
    liveRefresh: await models.RefreshToken.count({ where: { userId, revokedAt: null }, transaction }),
    liveResets: await models.PasswordResetToken.count({ where: { userId, usedAt: null }, transaction }),
    livePairing: await models.PairingCode.count({ where: { userId, usedAt: null }, transaction }),
    identities: await models.UserIdentity.count({ where: { userId }, transaction }),
    audit: await models.AccountAuditLog.findAll({ where: { userId, action: 'auth.signup' }, transaction }),
  }));

const inviteAccepted = (company: Company, inviteId: string): Promise<boolean> =>
  db.tenant(company.orgId, async ({ models, transaction }) => (await models.Invite.findOne({ where: { id: inviteId }, transaction }))?.acceptedAt != null);

/** The shape of an answer, without the values that differ per account. */
const shapeOf = (answer: Answer) => ({
  status: answer.status,
  keys: Object.keys(answer.body).sort(),
  userKeys: Object.keys(answer.body['user'] ?? {}).sort(),
  cookies: answer.cookies.map((c) => c.split('=')[0]).sort(),
});

describe('POST /invites/{token}/accept to an address with an unconfirmed account (T-254)', () => {
  it('the invitee takes the account over: its name and password, confirmed, member; nothing of the sign-up survives', async () => {
    const squatter = await squatted();
    const { company, token, inviteId } = await companyInviting(squatter.email);
    const answer = await acceptCall(token, { name: 'Владелец', password: PASSWORD });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ user: { id: squatter.userId, email: squatter.email, name: 'Владелец' } });
    expect(answer.cookies.some((c) => c.startsWith('dozor_session='))).toBe(true);
    expect(await roleOf(company, squatter.userId)).toBe('viewer');
    expect(await inviteAccepted(company, inviteId)).toBe(true);

    const state = await accountOf(squatter.userId);
    expect(state.user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(state.user?.name).toBe('Владелец');
    // Only the session of this answer is live: the web and app sessions of the sign-up and their refresh tokens ended.
    expect(state.liveSessions).toBe(1);
    expect(state.liveRefresh).toBe(0);
    expect(state.liveResets).toBe(0);
    expect(state.livePairing).toBe(0);
    expect(state.identities).toBe(0);
    expect(state.credentials?.totpEnabledAt).toBeNull();
    expect(state.credentials?.totpSecretEnc).toBeNull();
    expect(state.backupCodes).toBe(0);
    expect(state.devices).toBe(0);
    expect(state.contacts).toBe(0);
    const hasher = api.get<PasswordHasher>(PASSWORD_HASHER);
    expect((await verifyPassword(hasher, state.credentials?.passwordHash ?? null, PASSWORD)).ok).toBe(true);
    expect((await verifyPassword(hasher, state.credentials?.passwordHash ?? null, SQUATTER_PASSWORD)).ok).toBe(false);
    expect(state.audit.map((e) => e.diff)).toContainEqual(expect.objectContaining({ after: expect.objectContaining({ via: 'invite', took_over: 'unconfirmed_address', sessions_ended: 2 }) as unknown }));
    expect(ended).toContain(squatter.userId);

    // The squatter's cookie no longer signs in (401 on a usable link); the invitee's new password does, the old one does not.
    const other = await companyInviting(squatter.email);
    expect((await acceptCall(other.token, {}, { cookie: squatter.cookie })).status).toBe(401);
    expect((await post('/auth/login', { email: squatter.email, password: SQUATTER_PASSWORD })).body).toMatchObject({ error: { code: 'invalid_credentials' } });
    expect((await post('/auth/login', { email: squatter.email, password: PASSWORD })).status).toBe(200);
  });

  it('unconfirmed and no account answer alike (web and app): no enumeration through the acceptance', async () => {
    for (const client of [undefined, 'ios/1.0']) {
      const init = client === undefined ? {} : { client };
      const fresh = await companyInviting(email());
      // A sign-up account without a credentials row at all: the takeover makes one.
      const bare = await createPerson(db);
      const taken = await companyInviting(bare.email);
      const forNew = await acceptCall(fresh.token, { name: 'Новый', password: PASSWORD }, init);
      const forUnconfirmed = await acceptCall(taken.token, { name: 'Новый', password: PASSWORD }, init);
      expect(forNew.status).toBe(200);
      expect(shapeOf(forUnconfirmed)).toEqual(shapeOf(forNew));
      expect((forUnconfirmed.body['user'] as { id: string }).id).toBe(bare.userId);
      const state = await accountOf(bare.userId);
      expect((await verifyPassword(api.get<PasswordHasher>(PASSWORD_HASHER), state.credentials?.passwordHash ?? null, PASSWORD)).ok).toBe(true);
    }
  });

  it('a weak password is refused for an unconfirmed address as for a new one, and nothing of the account changes', async () => {
    const squatter = await squatted();
    const { company, token, inviteId } = await companyInviting(squatter.email);
    const weak = await acceptCall(token, { name: 'X', password: WEAK });
    const fresh = await companyInviting(email());
    const weakNew = await acceptCall(fresh.token, { name: 'X', password: WEAK });
    expect(weakNew.body).toMatchObject({ error: { code: 'password_weak' } });
    expect(weak.status).toBe(weakNew.status);
    expect(weak.body).toEqual(weakNew.body);
    const state = await accountOf(squatter.userId);
    expect(state.user?.emailVerifiedAt).toBeNull();
    expect(state.liveSessions).toBe(2);
    expect(await roleOf(company, squatter.userId)).toBeNull();
    expect(await inviteAccepted(company, inviteId)).toBe(false);
  });

  it('a confirmed address still answers 409 (sign in first), before the password is checked; nothing changes', async () => {
    const person = await createPerson(db);
    await db.user(person.userId, ({ models, transaction }) => models.User.update({ emailVerifiedAt: new Date() }, { where: { id: person.userId }, transaction }));
    const { company, token, inviteId } = await companyInviting(person.email);
    expect((await acceptCall(token, { name: 'X', password: PASSWORD })).body).toMatchObject({ error: { code: 'conflict' } });
    expect((await acceptCall(token, { name: 'X', password: WEAK })).body).toMatchObject({ error: { code: 'conflict' } });
    expect(await roleOf(company, person.userId)).toBeNull();
    expect(await inviteAccepted(company, inviteId)).toBe(false);
    expect((await accountOf(person.userId)).user?.name).toBe('Hidden Name');
  });

  it.each([
    ['confirmed by the mailbox owner', { emailVerifiedAt: new Date() }],
    ['given another address', { email: email() }],
  ])('%s between the lookup and the transaction: 409, the account and the invite unchanged', async (_what, change) => {
    const squatter = await squatted();
    const { company, token, inviteId } = await companyInviting(squatter.email);
    // The account row held FOR UPDATE (as verify-email or a reset of the owner would update it) while the acceptance runs.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const held = db.user(squatter.userId, async ({ models, transaction }) => {
      await models.User.findOne({ where: { id: squatter.userId }, lock: transaction.LOCK.UPDATE, transaction });
      locked();
      await gate;
      await models.User.update(change, { where: { id: squatter.userId }, transaction });
    });
    await taken;
    const accepting = acceptCall(token, { name: 'Захватчик', password: PASSWORD });
    let settled = false;
    void accepting.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(settled).toBe(false);
    release();
    await held;
    expect((await accepting).body).toMatchObject({ error: { code: 'conflict' } });
    const state = await accountOf(squatter.userId);
    expect(state.user?.name).toBe('Hidden Name');
    expect(state.liveSessions).toBe(2);
    expect(state.credentials?.totpEnabledAt).toBeInstanceOf(Date);
    expect([state.backupCodes > 0, state.devices, state.contacts, state.identities]).toEqual([true, 1, 1, 1]);
    expect((await verifyPassword(api.get<PasswordHasher>(PASSWORD_HASHER), state.credentials?.passwordHash ?? null, SQUATTER_PASSWORD)).ok).toBe(true);
    expect(await roleOf(company, squatter.userId)).toBeNull();
    expect(await inviteAccepted(company, inviteId)).toBe(false);
  });
});
