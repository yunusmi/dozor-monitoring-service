// T-382: the company-required second factor end to end on the database of the slot: the real sign-in (session cookie and app access
// token), the real TOTP setup of /me/mfa, the owner's switch of the orgs module, and the check of the request pipeline.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, KEY, type Person } from '../../test/support.ts';
import {
  call as authCall,
  type Answer,
  type CallOptions,
  cookieOf,
  newEmail,
  PASSWORD,
  type TestAuthApi,
  totpAt,
  waitForMail,
  SETTINGS,
} from '../modules/auth/integration-support.ts';
import type { AuthMail } from '../modules/auth/mail.ts';
import { defineAuthModules } from '../modules/auth/module.ts';
import { defineMeModule } from '../modules/me/module.ts';
import { defineOrgsModule } from '../modules/orgs/module.ts';
import { createApi } from './bootstrap.ts';
import { createLogger } from './logger.ts';
import type { ApiDatabase } from './tokens.ts';

let db: ApiDatabase;
let api: TestAuthApi;
let app: INestApplication;
const mails: AuthMail[] = [];

beforeAll(async () => {
  db = appDatabase();
  const auth = defineAuthModules({ settings: SETTINGS, mailer: { send: (mail) => void mails.push(mail) }, sessionEvents: { sessionEnded: () => undefined } });
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [auth.auth, defineMeModule(auth.core), { name: 'orgs', module: defineOrgsModule(auth.core, { delivery: { deliver: () => Promise.resolve() }, previewEmail: 'full', mfaSwitch: 'own_second_factor' }) }],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  api = {
    app,
    base,
    host: new URL(base).host,
    mails,
    ended: [],
    logs: [],
    identity: { subject: '1', email: null, emailVerified: false, name: null },
    advance: () => undefined,
    now: () => Date.now(),
    close: () => app.close(),
  };
});
afterAll(async () => {
  await app.close();
  await db.close();
});

const call = (path: string, options: CallOptions = {}): Promise<Answer> => authCall(api, `/api/v1${path}`, options);
const codeOf = (answer: Answer): string | undefined => answer.body.error?.code;

interface Account extends Person {
  readonly cookie: string;
}

/** A confirmed account with its web session (the cookie), as the web app gets it. */
async function account(): Promise<Account> {
  const email = newEmail();
  expect((await call('/auth/signup', { method: 'POST', body: { email, password: PASSWORD } })).status).toBe(201);
  const mail = await waitForMail(api, email, 'verify_code');
  if (mail.kind !== 'verify_code') throw new Error('no code');
  const verified = await call('/auth/verify-email', { method: 'POST', body: { email, code: mail.code, password: PASSWORD } });
  const cookie = cookieOf(verified, 'dozor_session');
  if (cookie === undefined) throw new Error('no session');
  return { email, cookie, userId: String((verified.body['user'] as { id: string }).id) };
}

/** TOTP switched on through /me/mfa/setup and /me/mfa/enable, with the session of the account. */
async function enableTotp(person: Account): Promise<void> {
  const setup = await call('/me/mfa/setup', { method: 'POST', cookie: person.cookie });
  expect(setup.status).toBe(200);
  const secret = String(setup.body['secret']);
  const enabled = await call('/me/mfa/enable', { method: 'POST', cookie: person.cookie, body: { code: totpAt(secret, Date.now()) } });
  expect(enabled.status).toBe(200);
}

/** The access token of the mobile app (password sign-in of an account without TOTP). */
async function appToken(person: Account): Promise<string> {
  const login = await call('/auth/login', { method: 'POST', client: 'ios/1.0', body: { email: person.email, password: PASSWORD } });
  const tokens = login.body['tokens'] as { access_token?: string } | undefined;
  if (tokens?.access_token === undefined) throw new Error(`login ${login.status}`);
  return tokens.access_token;
}

/** A company made by `owner` through POST /orgs (so it has its settings row), with `members` as engineers. */
async function company(owner: Account, ...members: Account[]): Promise<Company & { path: string }> {
  const made = await call('/orgs', {
    method: 'POST',
    cookie: owner.cookie,
    headers: { 'idempotency-key': randomUUID() },
    body: { name: 'MFA Co', region: 'eu', timezone: 'Europe/Berlin', environments: [{ name: 'Production', key: 'production' }] },
  });
  expect(made.status).toBe(201);
  const org = { orgId: String(made.body['id']), slug: String(made.body['slug']), envId: '' };
  for (const member of members) await addMember(db, org, member, 'engineer');
  return { ...org, path: `/orgs/${org.orgId}` };
}

describe('company-required second factor in the pipeline (T-382)', () => {
  it('a member without TOTP: allowed while off; from the next request of the SAME session refused once on; allowed again when off', async () => {
    const owner = await account();
    const member = await account();
    const org = await company(owner, member);
    await enableTotp(owner);
    expect((await call(org.path, { cookie: member.cookie })).status).toBe(200);
    expect((await call(`${org.path}/members`, { cookie: member.cookie })).status).toBe(200);

    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    for (const path of [org.path, `${org.path}/members`]) {
      const refused = await call(path, { cookie: member.cookie });
      expect([refused.status, codeOf(refused), refused.body.error?.field]).toEqual([403, 'mfa_required', undefined]);
    }
    // A change is refused before anything is written: the member stays a member.
    expect(codeOf(await call(`${org.path}/leave`, { method: 'POST', cookie: member.cookie, headers: { 'idempotency-key': randomUUID() } }))).toBe('mfa_required');
    // The owner (with TOTP) keeps working.
    expect((await call(org.path, { cookie: owner.cookie })).status).toBe(200);

    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: false } })).status).toBe(200);
    expect((await call(org.path, { cookie: member.cookie })).status).toBe(200);
  });

  it('a refused member keeps the session and reaches every account route: profile, companies, sessions, TOTP setup, sign-out', async () => {
    const owner = await account();
    const member = await account();
    const org = await company(owner, member);
    await enableTotp(owner);
    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    expect(codeOf(await call(org.path, { cookie: member.cookie }))).toBe('mfa_required');
    expect((await call('/me', { cookie: member.cookie })).status).toBe(200);
    const companies = await call('/me/orgs', { cookie: member.cookie });
    expect(companies.status).toBe(200);
    expect((companies.body['items'] as { id: string }[]).map((item) => item.id)).toContain(org.orgId);
    expect((await call('/me/sessions', { cookie: member.cookie })).status).toBe(200);
    // Switching TOTP on lets the same session in at once.
    await enableTotp(member);
    expect((await call(org.path, { cookie: member.cookie })).status).toBe(200);
    expect((await call('/auth/logout', { method: 'POST', cookie: member.cookie })).status).toBe(204);
  });

  it('the app access token is refused the same way; another company of the person without the requirement stays open', async () => {
    const owner = await account();
    const member = await account();
    const strict = await company(owner, member);
    const open = await company(owner, member);
    await enableTotp(owner);
    const token = await appToken(member);
    expect((await call(strict.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    const refused = await call(strict.path, { bearer: token, client: 'ios/1.0' });
    expect([refused.status, codeOf(refused)]).toEqual([403, 'mfa_required']);
    expect((await call(open.path, { bearer: token, client: 'ios/1.0' })).status).toBe(200);
    expect((await call('/me', { bearer: token, client: 'ios/1.0' })).status).toBe(200);
  });

  it('the shipped policy binds owners too: a second owner without TOTP is refused, with TOTP let in', async () => {
    const owner = await account();
    const second = await account();
    const org = await company(owner);
    await db.tenant(org.orgId, { userId: second.userId }, ({ models, transaction }) =>
      models.Membership.create({ orgId: org.orgId, userId: second.userId, role: 'owner', scopeKind: 'all', envScope: [] }, { transaction }),
    );
    await enableTotp(owner);
    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    expect(codeOf(await call(org.path, { cookie: second.cookie }))).toBe('mfa_required');
    // Not even switching it off: the owner sets up TOTP first.
    expect(codeOf(await call(org.path, { method: 'PATCH', cookie: second.cookie, body: { mfa_required: false } }))).toBe('mfa_required');
    await enableTotp(second);
    expect((await call(org.path, { cookie: second.cookie })).status).toBe(200);
  });

  it('a stranger still gets not_found, never mfa_required (the company is not confirmed)', async () => {
    const owner = await account();
    const stranger = await account();
    const org = await company(owner);
    await enableTotp(owner);
    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    expect(codeOf(await call(org.path, { cookie: stranger.cookie }))).toBe('not_found');
  });
});
