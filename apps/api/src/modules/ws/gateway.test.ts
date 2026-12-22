// The gateway in a real Nest application on the ws adapter, with real WebSockets, a stub authenticator (sessions come with T-030) and a
// database stand-in. The client side is the web panel's own SocketClient (apps/web/src/app/api/socket.ts), so the protocol is checked
// against the code the screens of T-038 and T-057 use, not against a copy of it.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type INestApplication, Injectable, Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi, type ApiDependencies } from '../../app/bootstrap.ts';
import { ApiError } from '../../app/errors.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase, Clock } from '../../app/tokens.ts';
import { defineWsModule, REALTIME, type Realtime } from './module.ts';
import { CLOSE, DEFAULT_OPTIONS } from './protocol.ts';

const ORG_A = '0190a5b0-0000-7000-8000-00000000000a';
const ORG_B = '0190a5b0-0000-7000-8000-00000000000b';
const A_PROD = '0190a5b0-0000-7000-8000-0000000000a1';
const A_STAGE = '0190a5b0-0000-7000-8000-0000000000a2';
const B_PROD = '0190a5b0-0000-7000-8000-0000000000b1';
const ALICE = '0190a5b0-0000-7000-8000-0000000000c1';
const LIMITED = '0190a5b0-0000-7000-8000-0000000000c2';
const BOB = '0190a5b0-0000-7000-8000-0000000000c3';
const SESSION_SECRET = 'sess-secret-do-not-log';

type Row = { role: string; scopeKind: 'all' | 'list'; envScope: string[] };
const MEMBERS: Record<string, Record<string, Row>> = {
  [ORG_A]: { [ALICE]: { role: 'owner', scopeKind: 'all', envScope: [] }, [LIMITED]: { role: 'engineer', scopeKind: 'list', envScope: [A_STAGE] } },
  [ORG_B]: { [BOB]: { role: 'admin', scopeKind: 'all', envScope: [] } },
};
const ENVIRONMENTS: Record<string, readonly string[]> = { [ORG_A]: [A_PROD, A_STAGE], [ORG_B]: [B_PROD] };

/** Tenant scopes only, with the two reads of the gateway; RLS is imitated by the company of the scope. Each scope logs its end. */
function fakeDatabase(log: string[]): ApiDatabase {
  const tenant = async (orgId: string, second: unknown, third?: unknown): Promise<unknown> => {
    const fn = (typeof second === 'function' ? second : third) as (scope: unknown) => Promise<unknown>;
    const scope = {
      orgId,
      transaction: { LOCK: { SHARE: 'share', UPDATE: 'update' } },
      models: {
        Membership: {
          findOne: ({ where }: { where: { userId: string } }) => {
            const row = MEMBERS[orgId]?.[where.userId];
            return Promise.resolve(row === undefined ? null : { userId: where.userId, teams: [], ...row });
          },
        },
        Environment: { findAll: () => Promise.resolve((ENVIRONMENTS[orgId] ?? []).map((id) => ({ id }))) },
        // No settings row: the company does not require a second factor (T-382), no credentials are read.
        OrgSettings: { findOne: () => Promise.resolve(null) },
      },
    };
    try {
      const value = await fn(scope);
      log.push(`commit ${orgId}`);
      return value;
    } catch (error) {
      log.push(`rollback ${orgId}`);
      throw error;
    }
  };
  return { models: {}, tenant, user: () => Promise.reject(new Error('no user scopes here')), lookup: () => Promise.reject(new Error('no lookups')), close: () => Promise.resolve() } as unknown as ApiDatabase;
}

/** The session of the tests: cookie `dz_session=<secret>.<userId>`; a wrong secret is a credential that is there but invalid. */
@Injectable()
class StubSession implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const raw = request.cookie('dz_session');
    if (raw === undefined) return Promise.resolve(null);
    const [secret, userId] = raw.split('.');
    if (secret !== SESSION_SECRET || userId === undefined || ENDED.has(userId)) return Promise.reject(new ApiError('unauthenticated', 'not signed in'));
    return Promise.resolve({ kind: 'user', userId, via: 'session', sessionId: null, source: 'web' });
  }
}

/** Sessions and tokens of these people have ended (logout, revoke). */
const ENDED = new Set<string>();
const BEARER_SECRET = 'bearer-secret-do-not-log';

/** The mobile access token of the tests: `Authorization: Bearer <secret>.<userId>`. */
@Injectable()
class StubBearer implements Authenticator {
  readonly kind = 'bearer' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return Promise.resolve(null);
    const [secret, userId] = header.slice('Bearer '.length).split('.');
    if (secret !== BEARER_SECRET || userId === undefined || ENDED.has(userId)) return Promise.reject(new ApiError('unauthenticated', 'not signed in'));
    return Promise.resolve({ kind: 'user', userId, via: 'bearer', sessionId: null, source: 'ios' });
  }
}
@Module({ providers: [StubSession, StubBearer], exports: [StubSession, StubBearer] })
class StubAuthModule {}

interface Started {
  readonly app: INestApplication;
  readonly url: string;
  readonly realtime: Realtime;
  readonly database: ApiDatabase;
  readonly scopes: string[];
  readonly logs: string[];
}

/**
 * The API as the process builds it (createApi installs the ws adapter), with test modules, limits and a database stand-in. A clock
 * freezes the windows of the limits (a slow, loaded run never sees one end between two connections).
 */
async function start(limits?: ApiDependencies['limits'], trustedProxies?: readonly string[], clock?: Clock): Promise<Started> {
  const scopes: string[] = [];
  const logs: string[] = [];
  const database = fakeDatabase(scopes);
  const app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [
      { name: 'ws', module: defineWsModule({ ...DEFAULT_OPTIONS, maxFrameBytes: 8 * 1024 }) },
      { name: 'stub-auth', module: StubAuthModule, authenticators: [StubSession, StubBearer] },
    ],
    limits: limits ?? { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
    ...(trustedProxies === undefined ? {} : { trustedProxies }),
    ...(clock === undefined ? {} : { clock }),
  });
  await app.listen(0, '127.0.0.1');
  const http = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1');
  return { app, url: `${http.replace(/^http/, 'ws')}/ws`, realtime: app.get<Realtime>(REALTIME, { strict: false }), database, scopes, logs };
}

// ---- the web client ----------------------------------------------------------------------------------------------------------------

interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number): void;
}
interface WebSocketClient {
  start(): void;
  stop(): void;
  getStatus(): string;
  ignored: number;
}
type SocketClientClass = new (options: {
  url: string;
  orgId: string;
  envIds: readonly string[];
  createSocket: (url: string) => SocketLike;
  onEvent: (event: { type: string; org_id: string; env_id: string | null }) => void;
  onResync: () => void;
  onRejected?: () => void;
  onStatus?: (status: string) => void;
  backoff?: { baseMs: number; maxMs: number; factor: number };
  random?: () => number;
}) => WebSocketClient;

// A computed path: the web file is loaded at run time, not type-checked under the API's tsconfig.
const WEB_SOCKET = pathToFileURL(join(import.meta.dirname, '..', '..', '..', '..', 'web', 'src', 'app', 'api', 'socket.ts')).href;
let SocketClient: SocketClientClass;

/** Node's WebSocket as the panel's SocketLike, with the cookie and the Origin a browser would send. */
function nodeSocket(headers: Record<string, string>): (url: string) => SocketLike {
  return (url) => {
    const ws = new WebSocket(url, { headers });
    const adapter: SocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null, send: (d) => ws.send(d), close: (c) => ws.close(c) };
    ws.onopen = () => adapter.onopen?.();
    ws.onmessage = (event) => adapter.onmessage?.({ data: event.data });
    ws.onclose = (event) => adapter.onclose?.({ code: event.code });
    ws.onerror = () => adapter.onerror?.();
    return adapter;
  };
}

const cookieOf = (userId: string, secret = SESSION_SECRET): string => `dz_session=${secret}.${userId}`;
/** The panel is served by the same host as /ws: the Origin of the page is the http origin of the gateway. */
const sameOrigin = (): string => new URL(s.url.replace(/^ws/, 'http')).origin;
const browser = (userId: string, origin = sameOrigin()): Record<string, string> => ({ cookie: cookieOf(userId), origin });

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A raw connection: what was received and how it closed. */
function raw(url: string, headers: Record<string, string>): { ws: WebSocket; got: string[]; closed: Promise<number>; opened: Promise<void> } {
  const ws = new WebSocket(url, { headers });
  const got: string[] = [];
  ws.onmessage = (event) => got.push(String(event.data));
  ws.onerror = () => undefined;
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)));
  const opened = new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
  return { ws, got, closed, opened };
}

const at = '2026-12-04T10:00:00.000Z';
const incident = (orgId: string, envId: string | null, number = 1): WsServerEvent => ({
  type: 'incident.opened',
  org_id: orgId,
  env_id: envId,
  at,
  data: { incident_id: ALICE, number, status: 'triggered', severity: 'critical' },
});

/** Publishes like a module does: staged in a tenant scope, sent after it committed. */
async function publish(s: Started, event: WsServerEvent, fail = false): Promise<void> {
  await s.realtime.withCommit((stage) =>
    s.database.tenant(event.org_id, (scope) => {
      s.realtime.publish(stage, scope, event);
      return fail ? Promise.reject(new Error('rolled back')) : Promise.resolve();
    }),
  );
}

let s: Started;

/** Number of the events that only wait until the subscription is in place (sent repeatedly, filtered out). */
const PROBE = 999;
const real = (events: readonly unknown[]): (WsServerEvent & { data: { number?: number } })[] =>
  (events as (WsServerEvent & { data: { number?: number } })[]).filter((e) => e.data.number !== PROBE);

beforeAll(async () => {
  SocketClient = ((await import(/* @vite-ignore */ WEB_SOCKET)) as { SocketClient: SocketClientClass }).SocketClient;
  s = await start();
});
afterAll(async () => {
  await s.app.close();
});

describe('the web SocketClient against the gateway', () => {
  it('connects with the session cookie, subscribes, resyncs on open and receives events published after commit', async () => {
    const events: { type: string; env_id: string | null }[] = [];
    let resyncs = 0;
    const client = new SocketClient({
      url: s.url,
      orgId: ORG_A,
      envIds: [A_PROD, A_STAGE],
      createSocket: nodeSocket(browser(ALICE)),
      onEvent: (event) => events.push(event),
      onResync: () => (resyncs += 1),
    });
    client.start();
    try {
      await until(() => client.getStatus() === 'open' && resyncs === 1);
      // The subscribe is handled on the server after the open; an event of the company arrives once it is in place.
      await until(() => {
        void publish(s, incident(ORG_A, A_PROD, PROBE));
        return events.length > 0;
      });
      await publish(s, incident(ORG_A, A_STAGE, 2));
      await publish(s, incident(ORG_B, B_PROD, 3));
      await expect(publish(s, incident(ORG_A, A_PROD, 4), true)).rejects.toThrow('rolled back');
      await publish(s, incident(ORG_A, null, 5));
      await until(() => real(events).length >= 2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const numbers = real(events).map((e) => e.data.number);
      // 3: another company; 4: rolled back. Never delivered.
      expect(numbers).toEqual([2, 5]);
      expect(client.ignored).toBe(0);
    } finally {
      client.stop();
    }
  });

  it('a member limited to an environment receives only that environment over the real socket', async () => {
    const events: { env_id: string | null; type: string }[] = [];
    const client = new SocketClient({
      url: s.url,
      orgId: ORG_A,
      envIds: [A_PROD, A_STAGE],
      createSocket: nodeSocket(browser(LIMITED)),
      onEvent: (event) => events.push(event),
      onResync: () => undefined,
    });
    client.start();
    try {
      await until(() => {
        void publish(s, incident(ORG_A, A_STAGE, PROBE));
        return events.length > 0;
      });
      await publish(s, incident(ORG_A, A_PROD));
      await publish(s, incident(ORG_A, null));
      await publish(s, { type: 'schedule.changed', org_id: ORG_A, env_id: null, at, data: { schedule_id: ALICE } });
      await until(() => real(events).length > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(real(events).map((e) => [e.type, e.env_id])).toEqual([['schedule.changed', null]]);
    } finally {
      client.stop();
    }
  });

  it('a company the person is not in is refused with 4403: the client stops and re-probes the session', async () => {
    let rejected = 0;
    const client = new SocketClient({
      url: s.url,
      orgId: ORG_A,
      envIds: [A_PROD],
      createSocket: nodeSocket(browser(BOB)),
      onEvent: () => undefined,
      onResync: () => undefined,
      onRejected: () => (rejected += 1),
    });
    client.start();
    await until(() => rejected === 1);
    expect(client.getStatus()).toBe('idle');
    client.stop();
  });

  it('no session, or an invalid one, is refused with 4401 after the upgrade (so the client can tell it from a network error)', async () => {
    for (const headers of [{ origin: sameOrigin() }, { cookie: cookieOf(ALICE, 'wrong'), origin: sameOrigin() }]) {
      let rejected = 0;
      const client = new SocketClient({
        url: s.url,
        orgId: ORG_A,
        envIds: [],
        createSocket: nodeSocket(headers),
        onEvent: () => undefined,
        onResync: () => undefined,
        onRejected: () => (rejected += 1),
      });
      client.start();
      await until(() => rejected === 1);
      client.stop();
    }
    const conn = raw(s.url, {});
    expect(await conn.closed).toBe(CLOSE.unauthenticated);
  });
});

describe('the gateway on the wire', () => {
  it('the session cookie from another origin is answered like no credential, 4401 (cross-site hijacking, no signed-in oracle)', async () => {
    const conn = raw(s.url, { cookie: cookieOf(ALICE), origin: 'https://evil.example' });
    expect(await conn.closed).toBe(CLOSE.unauthenticated);
    const anonymous = raw(s.url, { origin: 'https://evil.example' });
    expect(await anonymous.closed).toBe(CLOSE.unauthenticated);
  });

  it('a credential in the query string is ignored (only headers are read)', async () => {
    const [cookieName, cookieValue] = cookieOf(ALICE).split('=');
    const query = new URLSearchParams({ token: `${BEARER_SECRET}.${ALICE}`, access_token: `${BEARER_SECRET}.${ALICE}`, [cookieName ?? '']: cookieValue ?? '' });
    const conn = raw(`${s.url}?${query.toString()}`, { origin: sameOrigin() });
    expect(await conn.closed).toBe(CLOSE.unauthenticated);
  });

  it('a bearer token with no Origin (native app) connects, subscribes and receives events; a stale cookie does not hide it', async () => {
    for (const headers of [{ authorization: `Bearer ${BEARER_SECRET}.${BOB}` }, { authorization: `Bearer ${BEARER_SECRET}.${BOB}`, cookie: cookieOf(BOB, 'stale') }]) {
      const conn = raw(s.url, headers);
      await conn.opened;
      conn.ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG_B, env_ids: [B_PROD] }));
      await until(() => {
        void publish(s, incident(ORG_B, B_PROD, PROBE));
        return conn.got.length > 0;
      });
      conn.ws.close(1000);
      expect(await conn.closed).toBe(1000);
    }
  });

  it('accessChanged after a commit closes a removed member with 4403; sessionEnded closes every socket of the person with 4401', async () => {
    const saved = MEMBERS[ORG_A]?.[LIMITED];
    const member = raw(s.url, browser(LIMITED));
    const unsubscribed = raw(s.url, browser(ALICE));
    const subscribed = raw(s.url, browser(ALICE));
    const bearer = raw(s.url, { authorization: `Bearer ${BEARER_SECRET}.${ALICE}` });
    await Promise.all([member.opened, unsubscribed.opened, subscribed.opened, bearer.opened]);
    member.ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG_A, env_ids: [A_STAGE] }));
    subscribed.ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG_A, env_ids: [A_PROD] }));
    await until(() => {
      void publish(s, incident(ORG_A, A_STAGE, PROBE));
      void publish(s, incident(ORG_A, A_PROD, PROBE));
      return member.got.length > 0 && subscribed.got.length > 0;
    });
    try {
      delete MEMBERS[ORG_A]?.[LIMITED];
      await s.realtime.withCommit((stage) =>
        s.database.tenant(ORG_A, () => {
          s.realtime.accessChanged(stage, ORG_A, LIMITED);
          return Promise.resolve();
        }),
      );
      expect(await member.closed).toBe(CLOSE.forbidden);
      ENDED.add(ALICE);
      await s.realtime.withCommit((stage) =>
        s.database.tenant(ORG_A, () => {
          s.realtime.sessionEnded(stage, ALICE);
          return Promise.resolve();
        }),
      );
      expect(await Promise.all([unsubscribed.closed, subscribed.closed, bearer.closed])).toEqual([CLOSE.unauthenticated, CLOSE.unauthenticated, CLOSE.unauthenticated]);
    } finally {
      ENDED.delete(ALICE);
      if (saved !== undefined && MEMBERS[ORG_A] !== undefined) MEMBERS[ORG_A][LIMITED] = saved;
    }
  });

  it('a frame above the limit is closed by ws with 1009 before it is parsed', async () => {
    const conn = raw(s.url, browser(ALICE));
    await conn.opened;
    conn.ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG_A, env_ids: [], pad: 'x'.repeat(9 * 1024) }));
    expect(await conn.closed).toBe(CLOSE.tooBig);
  });

  it('a malformed message is closed with 1008', async () => {
    const conn = raw(s.url, browser(ALICE));
    await conn.opened;
    conn.ws.send('{"type":"subscribe","org_id":"x"}');
    expect(await conn.closed).toBe(CLOSE.policy);
  });

  it('the membership is read in a tenant scope of the named company, which ends with a commit, never another company', async () => {
    const before = s.scopes.length;
    const conn = raw(s.url, browser(BOB));
    await conn.opened;
    conn.ws.send(JSON.stringify({ type: 'subscribe', org_id: ORG_B, env_ids: [B_PROD] }));
    await until(() => s.scopes.length > before);
    expect(s.scopes.slice(before)).toEqual([`commit ${ORG_B}`]);
    conn.ws.close(1000);
    await conn.closed;
  });

  it('logs carry no session secret', () => {
    expect(s.logs.join('\n')).not.toContain(SESSION_SECRET);
    expect(s.logs.join()).not.toContain(BEARER_SECRET);
  });
});

describe('the address limit of the foundation covers upgrades', () => {
  // One upgrade per address in a window that never ends: the clock is frozen, so a slow, loaded run cannot start a new window between
  // two connections of a case.
  const ONE_PER_WINDOW: ApiDependencies['limits'] = { address: { limit: 1, windowMs: 60_000 }, caller: { limit: 100, windowMs: 60_000 } };
  const frozen: Clock = () => new Date(at);

  /**
   * How the gateway answered an upgrade without a credential, by the close code alone: 4401 = let through by the address limit and
   * refused by the authentication behind it, 1013 = refused by the address limit. A close always comes, also when the handshake fails
   * (1006), so no step waits for an event that may never fire (`open` does not fire after a failed handshake). Each case awaits one
   * answer before it opens the next connection, so the limit counts the upgrades in the order of the case.
   */
  const answer = (url: string, forwardedFor?: string): Promise<number> =>
    raw(url, forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }).closed;

  it('above it a connection is closed with 1013', async () => {
    const limited = await start(ONE_PER_WINDOW, undefined, frozen);
    try {
      expect(await answer(limited.url)).toBe(CLOSE.unauthenticated);
      expect(await answer(limited.url)).toBe(CLOSE.tryLater);
    } finally {
      await limited.app.close();
    }
  });

  it('behind TRUSTED_PROXIES the bucket is the forwarded client, like HTTP', async () => {
    const proxied = await start(ONE_PER_WINDOW, ['127.0.0.1'], frozen);
    try {
      expect(await answer(proxied.url, '203.0.113.1')).toBe(CLOSE.unauthenticated);
      // Another client behind the same proxy has its own bucket: let through, not refused with 1013.
      expect(await answer(proxied.url, '203.0.113.2')).toBe(CLOSE.unauthenticated);
      // The first client again: over its limit. A spoofed left part of the chain does not help (the nearest untrusted address counts).
      expect(await answer(proxied.url, '198.51.100.7, 203.0.113.1')).toBe(CLOSE.tryLater);
    } finally {
      await proxied.app.close();
    }
  });

  it('without TRUSTED_PROXIES X-Forwarded-For is ignored: the socket address is the key', async () => {
    const direct = await start(ONE_PER_WINDOW, undefined, frozen);
    try {
      expect(await answer(direct.url, '203.0.113.1')).toBe(CLOSE.unauthenticated);
      expect(await answer(direct.url, '203.0.113.2')).toBe(CLOSE.tryLater);
    } finally {
      await direct.app.close();
    }
  });
});
