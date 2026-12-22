// DatabaseAccess and archived environments (Q-65, T-177): the subscription check never grants an archived environment, and the
// company-wide recheck that an archive asks for (accessChanged with userId null) drops it from open subscriptions. A database stand-in
// that applies the `archivedAt` condition the way the database would: a reader that forgets it is seen here.
// T-382: a company that requires a second factor refuses a subscription of a member without one, and the company-wide recheck asked for
// when the requirement is switched on closes an open one (4403) before another event of the company reaches it.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { type INestApplication, Injectable, Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { type Caller, DatabaseAccess } from './access.ts';
import { defineWsModule, REALTIME, type Realtime } from './module.ts';
import { mayReceive } from './policy.ts';
import { DEFAULT_OPTIONS } from './protocol.ts';

const ORG = '0190a5b0-0000-7000-8000-00000000000a';
const PROD = '0190a5b0-0000-7000-8000-0000000000a1';
const STAGE = '0190a5b0-0000-7000-8000-0000000000a2';
const ALICE = '0190a5b0-0000-7000-8000-0000000000c1';
const LIMITED = '0190a5b0-0000-7000-8000-0000000000c2';
const SECRET = 'sess-secret-do-not-log';

type Row = { role: string; scopeKind: 'all' | 'list'; envScope: string[] };
const MEMBERS: Record<string, Row> = {
  [ALICE]: { role: 'admin', scopeKind: 'all', envScope: [] },
  [LIMITED]: { role: 'engineer', scopeKind: 'list', envScope: [STAGE] },
};
/** Environments of the company with their archive time (null: live). */
const ENVIRONMENTS = new Map<string, Date | null>([
  [PROD, null],
  [STAGE, null],
]);

/** org_settings.mfa_required of ORG (null: no settings row) and the people with TOTP switched on (user_credentials). */
const MFA = { required: false as boolean | null, totp: new Set<string>(), userScopes: [] as string[] };

/** Answers `archivedAt: null` (live only) or no condition (all); any other condition is refused, so the test sees what is asked. */
function environmentsWhere(where: Record<string, unknown> | undefined): { id: string }[] {
  const all = [...ENVIRONMENTS.entries()];
  if (where === undefined) return all.map(([id]) => ({ id }));
  if (Object.keys(where).length === 1 && where['archivedAt'] === null) return all.filter(([, at]) => at === null).map(([id]) => ({ id }));
  throw new Error('unexpected environment query');
}

function fakeDatabase(): ApiDatabase {
  const tenant = (orgId: string, second: unknown, third?: unknown): Promise<unknown> => {
    const fn = (typeof second === 'function' ? second : third) as (scope: unknown) => Promise<unknown>;
    return fn({
      orgId,
      transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
      models: {
        Membership: {
          findOne: ({ where }: { where: { userId: string } }) => {
            const row = orgId === ORG ? MEMBERS[where.userId] : undefined;
            return Promise.resolve(row === undefined ? null : { userId: where.userId, teams: [], ...row });
          },
        },
        Environment: { findAll: ({ where }: { where?: Record<string, unknown> }) => Promise.resolve(orgId === ORG ? environmentsWhere(where) : []) },
        OrgSettings: { findOne: () => Promise.resolve(orgId !== ORG || MFA.required === null ? null : { orgId, mfaRequired: MFA.required }) },
        // No UserCredential: the tenant scope has no app.user_id; the second factor comes with the authentication (Caller).
      },
    });
  };
  // No account scope may be opened by a check: it would be a second connection while the tenant one is held (hold-and-wait).
  const user = (userId: string): Promise<unknown> => {
    MFA.userScopes.push(userId);
    return Promise.reject(new Error('a second connection while one is held'));
  };
  return { models: {}, tenant, user, lookup: () => Promise.reject(new Error('no lookups')), close: () => Promise.resolve() } as unknown as ApiDatabase;
}

const event = (envId: string, number: number): WsServerEvent => ({
  type: 'incident.opened',
  org_id: ORG,
  env_id: envId,
  at: '2026-12-05T10:00:00.000Z',
  data: { incident_id: ALICE, number, status: 'triggered', severity: 'critical' },
});

async function archived<T>(envId: string, fn: () => Promise<T>): Promise<T> {
  ENVIRONMENTS.set(envId, new Date());
  try {
    return await fn();
  } finally {
    ENVIRONMENTS.set(envId, null);
  }
}

describe('DatabaseAccess.subscription', () => {
  const access = new DatabaseAccess([], fakeDatabase(), { maxInFlight: 2, maxWaiting: 10 });
  const alice: Caller = { userId: ALICE, via: 'session', secondFactor: false };
  const limited: Caller = { userId: LIMITED, via: 'session', secondFactor: false };

  it('an archived environment is never subscribed, also for an unlimited member', async () => {
    expect((await access.subscription(alice, ORG, [PROD, STAGE]))?.envIds).toEqual(new Set([PROD, STAGE]));
    await archived(STAGE, async () => {
      const unlimited = await access.subscription(alice, ORG, [PROD, STAGE]);
      expect(unlimited?.envIds).toEqual(new Set([PROD]));
      expect(unlimited === null ? true : mayReceive(unlimited, event(STAGE, 1))).toBe(false);
      // A member limited to the archived environment only: a subscription with nothing in it, never every environment.
      const narrow = await access.subscription(limited, ORG, [PROD, STAGE]);
      expect(narrow).toMatchObject({ unlimited: false });
      expect(narrow?.envIds.size).toBe(0);
    });
    // Restored: there again.
    expect((await access.subscription(limited, ORG, [STAGE]))?.envIds).toEqual(new Set([STAGE]));
  });

  it('T-382: a company that requires a second factor gives no subscription to a caller without one (owners too); with one it does; no second connection is ever opened', async () => {
    MFA.userScopes = [];
    try {
      for (const required of [false, null]) {
        MFA.required = required;
        expect(await access.subscription(alice, ORG, [PROD])).not.toBeNull();
      }
      MFA.required = true;
      expect(await access.subscription(alice, ORG, [PROD])).toBeNull();
      expect(await access.subscription(limited, ORG, [STAGE])).toBeNull();
      expect((await access.subscription({ ...alice, secondFactor: true }, ORG, [PROD]))?.envIds).toEqual(new Set([PROD]));
      expect(await access.subscription(limited, ORG, [STAGE])).toBeNull();
      expect(MFA.userScopes).toEqual([]);
    } finally {
      MFA.required = false;
    }
  });

  it('T-382: the caller carries the second factor its authenticator read; missing is none', async () => {
    const withSession = (secondFactor: boolean | undefined) =>
      new DatabaseAccess([{ kind: 'session', authenticate: () => Promise.resolve({ kind: 'user', userId: ALICE, via: 'session', sessionId: null, source: 'web', ...(secondFactor === undefined ? {} : { secondFactor }) }) }], fakeDatabase(), { maxInFlight: 2, maxWaiting: 10 });
    const request = { method: 'GET', headers: {}, params: {}, cookie: () => undefined };
    expect(await withSession(true).authenticate(request, true)).toEqual({ userId: ALICE, via: 'session', secondFactor: true });
    expect((await withSession(false).authenticate(request, true))?.secondFactor).toBe(false);
    expect((await withSession(undefined).authenticate(request, true))?.secondFactor).toBe(false);
  });
});

@Injectable()
class StubSession implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const raw = request.cookie('dz_session');
    if (raw === undefined) return Promise.resolve(null);
    const [secret, userId] = raw.split('.');
    if (secret !== SECRET || userId === undefined) return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId, via: 'session', sessionId: null, source: 'web', secondFactor: MFA.totp.has(userId) });
  }
}
@Module({ providers: [StubSession], exports: [StubSession] })
class StubAuthModule {}

describe('the recheck after an archive (accessChanged, company-wide)', () => {
  let app: INestApplication;
  let url = '';
  let realtime: Realtime;
  let database: ApiDatabase;

  beforeAll(async () => {
    database = fakeDatabase();
    app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger(() => undefined),
      // No spread of the company-wide recheck: the test waits for it, not for a random delay.
      modules: [
        { name: 'ws', module: defineWsModule({ ...DEFAULT_OPTIONS, broadcastSpreadMs: 0 }) },
        { name: 'stub-auth', module: StubAuthModule, authenticators: [StubSession] },
      ],
      limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
    });
    await app.listen(0, '127.0.0.1');
    url = `${(await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1').replace(/^http/, 'ws')}/ws`;
    realtime = app.get<Realtime>(REALTIME, { strict: false });
  });
  afterAll(async () => {
    await app.close();
  });

  const publish = (e: WsServerEvent): Promise<void> =>
    realtime.withCommit((stage) =>
      database.tenant(ORG, (scope) => {
        realtime.publish(stage, scope, e);
        return Promise.resolve();
      }),
    );
  const until = async (check: () => boolean, ms = 3000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const numbers = (got: string[], envId: string): number[] =>
    got
      .map((text) => JSON.parse(text) as { type?: string; env_id?: string; data?: { number?: number } })
      .filter((m) => m.type === 'incident.opened' && m.env_id === envId)
      .map((m) => m.data?.number ?? -1);

  it('an open subscription stops receiving events of the archived environment, keeps the others', async () => {
    const origin = new URL(url.replace(/^ws/, 'http')).origin;
    const ws = new WebSocket(url, { headers: { cookie: `dz_session=${SECRET}.${ALICE}`, origin } });
    const got: string[] = [];
    ws.onmessage = (m) => got.push(String(m.data));
    ws.onerror = () => undefined;
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG, env_ids: [PROD, STAGE] }));
    // Probes until the subscription is in place for both.
    await until(() => {
      void publish(event(STAGE, 1));
      void publish(event(PROD, 1));
      return numbers(got, STAGE).length > 0 && numbers(got, PROD).length > 0;
    });
    try {
      await archived(STAGE, async () => {
        // The archive commits and asks for a company-wide recheck, as environments.controller does.
        await realtime.withCommit((stage) =>
          database.tenant(ORG, () => {
            realtime.accessChanged(stage, ORG, null);
            return Promise.resolve();
          }),
        );
        // Pairs published one after the other (the archived environment first): the recheck has run when the production event of a
        // pair arrives without the one of the archived environment. Without the filter of access.ts this never happens (timeout).
        let dropped = false;
        for (let n = 100; n < 400 && !dropped; n += 1) {
          await publish(event(STAGE, n));
          await publish(event(PROD, n));
          await until(() => numbers(got, PROD).includes(n));
          dropped = !numbers(got, STAGE).includes(n);
          if (!dropped) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(dropped).toBe(true);
        // And it stays so.
        got.length = 0;
        await publish(event(STAGE, 1000));
        await publish(event(PROD, 1001));
        await until(() => numbers(got, PROD).includes(1001));
        expect(numbers(got, STAGE)).toEqual([]);
      });
    } finally {
      ws.close(1000);
    }
  });

  it('T-382: switched on, the company-wide recheck closes the socket of a member without a second factor (4403) before another event reaches it', async () => {
    const origin = new URL(url.replace(/^ws/, 'http')).origin;
    const ws = new WebSocket(url, { headers: { cookie: `dz_session=${SECRET}.${ALICE}`, origin } });
    const got: string[] = [];
    ws.onmessage = (m) => got.push(String(m.data));
    ws.onerror = () => undefined;
    const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG, env_ids: [PROD] }));
    await until(() => {
      void publish(event(PROD, 1));
      return numbers(got, PROD).length > 0;
    });
    try {
      // The owner switches the requirement on; the orgs module asks for the company-wide recheck after the COMMIT.
      MFA.required = true;
      await realtime.withCommit((stage) =>
        database.tenant(ORG, () => {
          realtime.accessChanged(stage, ORG, null);
          return Promise.resolve();
        }),
      );
      expect(await closed).toBe(4403);
      got.length = 0;
      await publish(event(PROD, 2000));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(numbers(got, PROD)).toEqual([]);

      // A new socket of the same person cannot subscribe again until the second factor is on; then it can.
      const again = new WebSocket(url, { headers: { cookie: `dz_session=${SECRET}.${ALICE}`, origin } });
      again.onerror = () => undefined;
      const refused = new Promise<number>((resolve) => again.addEventListener('close', (e) => resolve(e.code)));
      await new Promise<void>((resolve) => again.addEventListener('open', () => resolve()));
      again.send(JSON.stringify({ type: 'subscribe', org_id: ORG, env_ids: [PROD] }));
      expect(await refused).toBe(4403);

      MFA.totp.add(ALICE);
      const allowed = new WebSocket(url, { headers: { cookie: `dz_session=${SECRET}.${ALICE}`, origin } });
      const later: string[] = [];
      allowed.onmessage = (m) => later.push(String(m.data));
      allowed.onerror = () => undefined;
      await new Promise<void>((resolve) => allowed.addEventListener('open', () => resolve()));
      allowed.send(JSON.stringify({ type: 'subscribe', org_id: ORG, env_ids: [PROD] }));
      await until(() => {
        void publish(event(PROD, 3000));
        return numbers(later, PROD).length > 0;
      });
      allowed.close(1000);
    } finally {
      MFA.required = false;
      MFA.totp.clear();
      if (ws.readyState === ws.OPEN) ws.close(1000);
    }
  });
});
