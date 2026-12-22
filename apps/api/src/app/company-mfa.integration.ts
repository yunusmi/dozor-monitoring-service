// T-382: the company-required second factor end to end on the database of the slot: the real sign-in (session cookie and app access
// token), the real TOTP setup of /me/mfa, the owner's switch of the orgs module, the check of the request pipeline, and the realtime
// gateway /ws (a subscription of a refused member is closed and never made again until TOTP is on).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { url } from '../../test/slots.ts';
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
import { defineWsModule, REALTIME, type Realtime } from '../modules/ws/module.ts';
import { DEFAULT_OPTIONS } from '../modules/ws/protocol.ts';
import { createApi, defineApiModels } from './bootstrap.ts';
import { createLogger } from './logger.ts';
import type { ApiDatabase } from './tokens.ts';

let db: ApiDatabase;
let api: TestAuthApi;
let app: INestApplication;
const mails: AuthMail[] = [];

/** The API of these tests (auth, me, orgs, ws) on `database`. */
async function startApp(database: ApiDatabase): Promise<INestApplication> {
  const auth = defineAuthModules({ settings: SETTINGS, mailer: { send: (mail) => void mails.push(mail) }, sessionEvents: { sessionEnded: () => undefined } });
  const started = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      auth.auth,
      defineMeModule(auth.core),
      { name: 'orgs', module: defineOrgsModule(auth.core, { delivery: { deliver: () => Promise.resolve() }, previewEmail: 'full', mfaSwitch: 'own_second_factor' }) },
      // No spread of the company-wide recheck: the test waits for it, not for a random delay.
      { name: 'ws', module: defineWsModule({ ...DEFAULT_OPTIONS, broadcastSpreadMs: 0 }) },
    ],
    limits: { address: { limit: 100_000, windowMs: 60_000 }, caller: { limit: 100_000, windowMs: 60_000 } },
  });
  await started.listen(0, '127.0.0.1');
  return started;
}

beforeAll(async () => {
  db = appDatabase();
  app = await startApp(db);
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

describe('company-required second factor on the realtime gateway (T-382)', () => {
  const realtime = (): Realtime => app.get<Realtime>(REALTIME, { strict: false });
  const wsUrl = (): string => `${api.base.replace(/^http/, 'ws')}/ws`;
  const until = async (check: () => boolean, ms = 5000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const productionOf = async (orgId: string): Promise<string> => {
    const rows = await db.tenant(orgId, ({ models, transaction }) => models.Environment.findAll({ attributes: ['id'], transaction }));
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('no environment');
    return id;
  };
  const publish = (orgId: string, envId: string, number: number): Promise<void> => {
    const event: WsServerEvent = {
      type: 'incident.opened',
      org_id: orgId,
      env_id: envId,
      at: new Date().toISOString(),
      data: { incident_id: randomUUID(), number, status: 'triggered', severity: 'critical' },
    };
    return realtime().withCommit((stage) =>
      db.tenant(orgId, (scope) => {
        realtime().publish(stage, scope, event);
        return Promise.resolve();
      }),
    );
  };
  /** A socket of the app (bearer, no Origin) subscribed to the company; `numbers`: the incident numbers it received. */
  async function socket(token: string, orgId: string, envId: string) {
    const ws = new WebSocket(wsUrl(), { headers: { authorization: `Bearer ${token}` } });
    const got: number[] = [];
    ws.onmessage = (m) => {
      const parsed = JSON.parse(String(m.data)) as { type?: string; data?: { number?: number } };
      if (parsed.type === 'incident.opened') got.push(parsed.data?.number ?? -1);
    };
    ws.onerror = () => undefined;
    const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'subscribe', org_id: orgId, env_ids: [envId] }));
    return { ws, got, closed };
  }

  it('switched on: the open subscription of a member without TOTP is closed (4403) and gets no later event; a new one is refused until TOTP is on', async () => {
    const owner = await account();
    const member = await account();
    const org = await company(owner, member);
    const envId = await productionOf(org.orgId);
    await enableTotp(owner);
    const token = await appToken(member);

    const open = await socket(token, org.orgId, envId);
    await until(() => {
      void publish(org.orgId, envId, 1);
      return open.got.length > 0;
    });

    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);
    expect(await open.closed).toBe(4403);
    open.got.length = 0;
    await publish(org.orgId, envId, 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(open.got).toEqual([]);

    const again = await socket(token, org.orgId, envId);
    expect(await again.closed).toBe(4403);

    // TOTP switched on: the same app session subscribes again and receives the company's events.
    await enableTotp(member);
    const allowed = await socket(token, org.orgId, envId);
    await until(() => {
      void publish(org.orgId, envId, 3);
      return allowed.got.length > 0;
    });
    allowed.ws.close(1000);
  });
});

describe('company-required second factor on a small pool (T-382)', () => {
  // The check must never take a second connection while the request holds its tenant one: with nested scopes, two requests holding
  // both connections of this pool would each wait for a third until the acquire time-out (503), and every other company with them.
  const ACQUIRE_MS = 5_000;

  it('pool of 2: many concurrent requests of members with and without TOTP to a company that requires it all answer, none waits for the pool', async () => {
    const owner = await account();
    const withTotp = await account();
    const without = await account();
    const org = await company(owner, withTotp, without);
    await enableTotp(owner);
    await enableTotp(withTotp);
    expect((await call(org.path, { method: 'PATCH', cookie: owner.cookie, body: { mfa_required: true } })).status).toBe(200);

    const small = createAppDatabase(
      { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 2, acquireTimeoutMs: ACQUIRE_MS, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t382-pool' },
      defineApiModels,
    );
    const smallApp = await startApp(small);
    try {
      const smallBase = (await smallApp.getUrl()).replace('[::1]', '127.0.0.1');
      const onSmall: TestAuthApi = { ...api, app: smallApp, base: smallBase, host: new URL(smallBase).host, close: () => smallApp.close() };
      const people = [owner, withTotp, without];
      const started = Date.now();
      const answers = await Promise.all(
        Array.from({ length: 12 }, (_, i) => {
          const person = people[i % people.length] ?? owner;
          return authCall(onSmall, `/api/v1${i % 2 === 0 ? org.path : `${org.path}/members`}`, { cookie: person.cookie });
        }),
      );
      const took = Date.now() - started;
      const outcome = answers.map((answer, i) => [people[i % people.length] === without ? 'without' : 'with', answer.status, codeOf(answer)]);
      for (const [who, status, code] of outcome) {
        if (who === 'without') expect([status, code]).toEqual([403, 'mfa_required']);
        else expect(status).toBe(200);
      }
      expect(took).toBeLessThan(ACQUIRE_MS);
    } finally {
      await smallApp.close();
      await small.close();
    }
  });
});
