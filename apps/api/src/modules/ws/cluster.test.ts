// Two API instances over an in-memory broker (T-188): what one instance commits reaches the connections of the other within moments,
// the publishing instance delivers it once, a broker message never widens access, and a broker outage only falls back to the periodic
// recheck. Real Nest applications, real WebSockets, a stub session (sessions are T-030's) and a shared database stand-in.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { type INestApplication, Injectable, Module } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { ApiError } from '../../app/errors.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { type CommitHook, defineWsModule, REALTIME, REALTIME_RELAY, type Realtime, type RelayLifecycle } from './module.ts';
import { CLOSE, DEFAULT_OPTIONS, type RealtimeOptions } from './protocol.ts';
import { ORIGIN_HEADER, type RealtimeRelay } from './relay.ts';
import { MemoryBroker, pause, type RawSocket, rawSocket, until } from './testing.ts';

const ORG_A = '0190a5b0-0000-7000-8000-00000000000a';
const ORG_B = '0190a5b0-0000-7000-8000-00000000000b';
const A_PROD = '0190a5b0-0000-7000-8000-0000000000a1';
const A_STAGE = '0190a5b0-0000-7000-8000-0000000000a2';
const B_PROD = '0190a5b0-0000-7000-8000-0000000000b1';
const ALICE = '0190a5b0-0000-7000-8000-0000000000c1';
const LIMITED = '0190a5b0-0000-7000-8000-0000000000c2';
const BOB = '0190a5b0-0000-7000-8000-0000000000c3';

type Row = { role: string; scopeKind: 'all' | 'list'; envScope: string[] };
/** The shared database of both instances: memberships, environments and ended sessions. */
let MEMBERS: Record<string, Record<string, Row>> = {};
const ENVIRONMENTS: Record<string, readonly string[]> = { [ORG_A]: [A_PROD, A_STAGE], [ORG_B]: [B_PROD] };
const ENDED = new Set<string>();
const resetMembers = (): void => {
  MEMBERS = {
    [ORG_A]: { [ALICE]: { role: 'owner', scopeKind: 'all', envScope: [] }, [LIMITED]: { role: 'engineer', scopeKind: 'list', envScope: [A_STAGE] } },
    [ORG_B]: { [BOB]: { role: 'admin', scopeKind: 'all', envScope: [] } },
  };
};

function fakeDatabase(): ApiDatabase {
  const tenant = async (orgId: string, second: unknown, third?: unknown): Promise<unknown> => {
    const fn = (typeof second === 'function' ? second : third) as (scope: unknown) => Promise<unknown>;
    return fn({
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
    });
  };
  return { models: {}, tenant, user: () => Promise.reject(new Error('no user scopes')), lookup: () => Promise.reject(new Error('no lookups')), close: () => Promise.resolve() } as unknown as ApiDatabase;
}

/** Cookie `dz_session=<userId>`; a person in ENDED has no valid session any more (logout, revoke), on every instance. */
@Injectable()
class StubSession implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const userId = request.cookie('dz_session');
    if (userId === undefined) return Promise.resolve(null);
    if (ENDED.has(userId)) return Promise.reject(new ApiError('unauthenticated', 'not signed in'));
    return Promise.resolve({ kind: 'user', userId, via: 'session', sessionId: null, source: 'web' });
  }
}
@Module({ providers: [StubSession], exports: [StubSession] })
class StubAuthModule {}

interface Instance {
  readonly app: INestApplication;
  readonly url: string;
  readonly realtime: Realtime;
  readonly relay: RealtimeRelay;
  readonly database: ApiDatabase;
  readonly logs: string[];
}

const open: INestApplication[] = [];
const sockets: RawSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.ws.close(1000);
  for (const app of open.splice(0)) await app.close();
  ENDED.clear();
  resetMembers();
});
resetMembers();

/** `admit`: false refuses the connects of this instance (the broker is still unreachable for it). */
async function instance(broker: MemoryBroker, id: string, options: Partial<RealtimeOptions> = {}, admit: () => boolean = () => true): Promise<Instance> {
  const logs: string[] = [];
  const database = fakeDatabase();
  const app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [
      {
        name: 'ws',
        module: defineWsModule(
          { ...DEFAULT_OPTIONS, ...options },
          { url: 'amqp://memory/realtime', connect: () => (admit() ? broker.connect() : Promise.reject(new Error('unreachable'))), instanceId: id, backoff: { initialMs: 20, maxMs: 100, factor: 2 } },
        ),
      },
      { name: 'stub-auth', module: StubAuthModule, authenticators: [StubSession] },
    ],
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
  });
  open.push(app);
  await app.listen(0, '127.0.0.1');
  const http = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1');
  const { relay } = app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false });
  if (relay === null) throw new Error('the instance has no relay');
  await until(() => relay.connected);
  return { app, url: `${http.replace(/^http/, 'ws')}/ws`, realtime: app.get<Realtime>(REALTIME, { strict: false }), relay, database, logs };
}

const at = '2026-12-04T10:00:00.000Z';
const PROBE = 999;
const incident = (orgId: string, envId: string | null, number: number): WsServerEvent => ({
  type: 'incident.opened',
  org_id: orgId,
  env_id: envId,
  at,
  data: { incident_id: ALICE, number, status: 'triggered', severity: 'critical' },
});
const numbers = (socket: RawSocket): number[] =>
  (socket.got as { data: { number?: number } }[]).map((event) => event.data.number ?? -1).filter((n) => n !== PROBE);

/** Publishes like a module: staged in a tenant scope of that instance, sent after it committed. */
async function publish(on: Instance, event: WsServerEvent): Promise<void> {
  await on.realtime.withCommit((stage) =>
    on.database.tenant(event.org_id, (scope) => {
      on.realtime.publish(stage, scope, event);
      return Promise.resolve();
    }),
  );
}
const commit = (on: Instance, work: (stage: CommitHook) => void): Promise<void> =>
  on.realtime.withCommit((stage) => {
    work(stage);
    return Promise.resolve();
  });

/** A signed-in socket subscribed to a company; resolves when events of that company reach it (probes from `via`). */
async function subscribed(on: Instance, userId: string, orgId: string, envIds: readonly string[], via: Instance, probeEnv: string): Promise<RawSocket> {
  const socket = rawSocket(on.url, { cookie: `dz_session=${userId}`, origin: new URL(on.url.replace(/^ws/, 'http')).origin });
  sockets.push(socket);
  await socket.opened;
  socket.ws.send(JSON.stringify({ type: 'subscribe', org_id: orgId, env_ids: envIds }));
  await until(() => {
    void publish(via, incident(orgId, probeEnv, PROBE));
    return socket.got.length > 0;
  });
  return socket;
}

describe('two API instances over the broker', () => {
  it('an event published through the API on A reaches subscribers on B, and each instance delivers it exactly once', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b');
    const onA = await subscribed(a, ALICE, ORG_A, [A_PROD], a, A_PROD);
    const onB = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    await publish(a, incident(ORG_A, A_PROD, 1));
    await publish(b, incident(ORG_A, A_PROD, 2));
    await until(() => numbers(onA).length >= 2 && numbers(onB).length >= 2);
    await pause(100); // a duplicate would arrive by now
    // Exactly once each; the order across instances is not promised (events are hints, README "Order and loss").
    expect(numbers(onA).sort((x, y) => x - y)).toEqual([1, 2]);
    expect(numbers(onB).sort((x, y) => x - y)).toEqual([1, 2]);
    // Each instance saw its own copies come back from the broker and skipped them.
    expect(a.relay.echoesSkipped).toBeGreaterThan(0);
    expect(b.relay.echoesSkipped).toBeGreaterThan(0);
    expect(broker.published.every((m) => m.headers[ORIGIN_HEADER] === 'instance-a' || m.headers[ORIGIN_HEADER] === 'instance-b')).toBe(true);
    // An event of another company never reaches them.
    await publish(a, incident(ORG_B, B_PROD, 3));
    await pause(100);
    expect(numbers(onB).sort((x, y) => x - y)).toEqual([1, 2]);
  });

  it('a logout on A closes every socket of the person on B with 4401 within moments, not after the periodic recheck', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b');
    const subscribedOnB = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    const signedInOnB = rawSocket(b.url, { cookie: `dz_session=${ALICE}`, origin: new URL(b.url.replace(/^ws/, 'http')).origin });
    sockets.push(signedInOnB);
    await signedInOnB.opened;
    const bob = await subscribed(b, BOB, ORG_B, [B_PROD], a, B_PROD);
    expect(DEFAULT_OPTIONS.recheckIntervalMs).toBe(120_000);
    const started = Date.now();
    ENDED.add(ALICE);
    await commit(a, (stage) => a.realtime.sessionEnded(stage, ALICE));
    expect(await Promise.all([subscribedOnB.closed, signedInOnB.closed])).toEqual([CLOSE.unauthenticated, CLOSE.unauthenticated]);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(bob.isClosed()).toBe(false);
  });

  it('a removed member on B is closed with 4403 after an accessChanged on A; a company-wide change rechecks the company', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b', { broadcastSpreadMs: 50 });
    const limited = await subscribed(b, LIMITED, ORG_A, [A_STAGE], a, A_STAGE);
    const alice = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    delete MEMBERS[ORG_A]?.[LIMITED];
    await commit(a, (stage) => a.realtime.accessChanged(stage, ORG_A, LIMITED));
    expect(await limited.closed).toBe(CLOSE.forbidden);
    expect(alice.isClosed()).toBe(false);
    // Company-wide (an environment or the company deleted): ALICE lost her membership too, found by the spread recheck.
    delete MEMBERS[ORG_A]?.[ALICE];
    await commit(a, (stage) => a.realtime.accessChanged(stage, ORG_A, null));
    expect(await alice.closed).toBe(CLOSE.forbidden);
  });

  it('a rolled back change sends nothing to the other instance', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    await instance(broker, 'instance-b');
    const before = broker.published.length;
    await expect(
      a.realtime.withCommit((stage) => {
        a.realtime.sessionEnded(stage, ALICE);
        a.realtime.accessChanged(stage, ORG_A, null);
        return Promise.reject(new Error('rolled back'));
      }),
    ).rejects.toThrow('rolled back');
    await pause(50);
    expect(broker.published.length).toBe(before);
  });
});

describe('what comes from the broker is never trusted', () => {
  it('an access or session message only makes B check the database again: it never grants or widens a subscription', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b');
    // LIMITED asks for both environments but may see only staging; BOB is no member of company A.
    const limited = await subscribed(b, LIMITED, ORG_A, [A_PROD, A_STAGE], a, A_STAGE);
    const bob = await subscribed(b, BOB, ORG_B, [B_PROD], a, B_PROD);
    broker.inject(`access.${ORG_A}`, { kind: 'access', org_id: ORG_A, user_id: LIMITED });
    broker.inject(`access.${ORG_A}`, { kind: 'access', org_id: ORG_A, user_id: BOB });
    broker.inject('session', { kind: 'session', user_id: BOB });
    broker.inject(`access.${ORG_A}`, { kind: 'access', org_id: ORG_A, user_id: null });
    await pause(150);
    await publish(a, incident(ORG_A, A_PROD, 1));
    await publish(a, incident(ORG_A, A_STAGE, 2));
    await until(() => numbers(limited).includes(2));
    await pause(100);
    expect(numbers(limited)).toEqual([2]);
    expect(numbers(bob)).toEqual([]);
    expect(limited.isClosed()).toBe(false);
    expect(bob.isClosed()).toBe(false);
  });

  it('a forged event goes only where the delivery rules allow; malformed messages are dropped and counted, never their content', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b');
    const bob = await subscribed(b, BOB, ORG_B, [B_PROD], a, B_PROD);
    // An event of company A cannot reach a subscriber of company B, whatever the message says.
    broker.inject(`event.${ORG_A}`, { kind: 'event', event: incident(ORG_A, A_PROD, 7) });
    broker.inject(`event.${ORG_B}`, { kind: 'event', event: incident(ORG_A, A_PROD, 8) }); // routing key and body disagree
    broker.inject(`event.${ORG_B}`, { kind: 'event', event: { ...incident(ORG_B, B_PROD, 9), secret: 'leak-me-not' } });
    broker.inject('session', Buffer.from('{not json leak-me-not'));
    await pause(150);
    expect(numbers(bob)).toEqual([]);
    const dropped = b.logs.filter((line) => line.includes('ws.relay_message_dropped'));
    expect(dropped.join('\n')).toMatch(/routing_mismatch/);
    expect(dropped.join('\n')).toMatch(/unknown_field/);
    expect(dropped.join('\n')).toMatch(/not_json/);
    expect(b.logs.join('\n')).not.toContain('leak-me-not');
  });

  it("a forged copy with B's own origin id only makes B skip it (it is never delivered twice, never widened)", async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b');
    const onB = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    broker.inject(`event.${ORG_A}`, { kind: 'event', event: incident(ORG_A, A_PROD, 5) }, { [ORIGIN_HEADER]: 'instance-b' });
    await pause(100);
    expect(numbers(onB)).toEqual([]);
  });
});

describe('a broker outage', () => {
  it('keeps the API running and delivering locally; what waited goes out after the reconnect', async () => {
    const broker = new MemoryBroker();
    let holdA = false;
    const a = await instance(broker, 'instance-a', {}, () => !holdA);
    const b = await instance(broker, 'instance-b');
    const onA = await subscribed(a, ALICE, ORG_A, [A_PROD], a, A_PROD);
    const bobOnB = await subscribed(b, BOB, ORG_B, [B_PROD], a, B_PROD);
    broker.down();
    await until(() => !a.relay.connected && !b.relay.connected);
    await publish(a, incident(ORG_A, A_PROD, 1));
    await until(() => numbers(onA).includes(1));
    // New connections still work on both instances.
    const late = rawSocket(b.url, { cookie: `dz_session=${ALICE}`, origin: new URL(b.url.replace(/^ws/, 'http')).origin });
    sockets.push(late);
    await late.opened;
    ENDED.add(BOB);
    await commit(a, (stage) => a.realtime.sessionEnded(stage, BOB));
    expect(a.relay.pending).toBeGreaterThan(0);
    await pause(100);
    expect(bobOnB.isClosed()).toBe(false);
    // B must be listening again before A sends: its queue lives only while it is connected (a message sent to the exchange before
    // that is lost for B, which then falls back to its periodic recheck, see the next test).
    holdA = true;
    broker.up();
    await until(() => b.relay.connected);
    holdA = false;
    expect(await bobOnB.closed).toBe(CLOSE.unauthenticated);
    expect(a.relay.pending).toBe(0);
    expect(numbers(onA)).toEqual([1]);
  });

  it('a revoke sent while B was away takes effect on B seconds after B is back (spread recheck), not at the periodic one', async () => {
    const broker = new MemoryBroker();
    let holdB = false;
    const a = await instance(broker, 'instance-a');
    const b = await instance(broker, 'instance-b', { broadcastSpreadMs: 200 }, () => !holdB);
    const aliceOnB = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    const bobOnB = await subscribed(b, BOB, ORG_B, [B_PROD], a, B_PROD);
    holdB = true;
    broker.down();
    await until(() => !b.relay.connected);
    broker.up();
    await until(() => a.relay.connected);
    // A is back and sends the logout at once; B has no queue yet, so the message is lost for B.
    ENDED.add(ALICE);
    await commit(a, (stage) => a.realtime.sessionEnded(stage, ALICE));
    await until(() => broker.published.some((m) => m.routingKey === 'session'));
    await pause(100);
    expect(aliceOnB.isClosed()).toBe(false);
    expect(DEFAULT_OPTIONS.recheckIntervalMs).toBe(120_000);
    const started = Date.now();
    holdB = false;
    expect(await aliceOnB.closed).toBe(CLOSE.unauthenticated);
    expect(Date.now() - started).toBeLessThan(2_000);
    await pause(300); // every spread recheck has run: the others keep their access
    expect(bobOnB.isClosed()).toBe(false);
  });

  it('without the broker a lost session is still found by the periodic recheck', async () => {
    const broker = new MemoryBroker();
    const a = await instance(broker, 'instance-a', { recheckIntervalMs: 400 });
    const b = await instance(broker, 'instance-b', { recheckIntervalMs: 400 });
    const onB = await subscribed(b, ALICE, ORG_A, [A_PROD], a, A_PROD);
    broker.down();
    await until(() => !b.relay.connected);
    ENDED.add(ALICE);
    // No message reaches B at all: its recheck (every ~0.3..0.5 s here, ~2 minutes in production) closes the socket.
    expect(await onB.closed).toBe(CLOSE.unauthenticated);
    expect(a.relay.connected).toBe(false);
  });
});
