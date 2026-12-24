// The protocol of one connection and the hub, with a fake socket and a fake access check: limits, isolation, heartbeat, rechecks,
// backpressure. The real sockets and Nest: gateway.test.ts.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { createLogger } from '../../app/logger.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import { type AccessChecker, type Caller, CheckCancelled, ChecksQueueFull, ConcurrencyLimit, wayOf } from './access.ts';
import type { AuthRequest } from '../../app/index.ts';
import { originAllowed, parseClientMessage, type WsClient } from './connection.ts';
import { RealtimeHub } from './hub.ts';
import { resolveSubscription, type MemberAccess } from './policy.ts';
import { CLOSE, DEFAULT_OPTIONS, type RealtimeOptions } from './protocol.ts';

const ORG_A = '0190a5b0-0000-7000-8000-00000000000a';
const ORG_B = '0190a5b0-0000-7000-8000-00000000000b';
const A_PROD = '0190a5b0-0000-7000-8000-0000000000a1';
const A_STAGE = '0190a5b0-0000-7000-8000-0000000000a2';
const B_PROD = '0190a5b0-0000-7000-8000-0000000000b1';
const ALICE = '0190a5b0-0000-7000-8000-0000000000c1';
const LIMITED = '0190a5b0-0000-7000-8000-0000000000c2';
const BOB = '0190a5b0-0000-7000-8000-0000000000c3';
const ENVS: Record<string, readonly string[]> = { [ORG_A]: [A_PROD, A_STAGE], [ORG_B]: [B_PROD] };

class FakeClient extends EventEmitter implements WsClient {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: string[] = [];
  closedWith: number | null = null;
  terminated = false;
  pings = 0;
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    if (this.readyState !== 1) return;
    this.closedWith = code ?? 1005;
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.terminated = true;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
  ping(): void {
    this.pings += 1;
  }
  text(value: unknown): void {
    this.emit('message', Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), false);
  }
  events(): WsServerEvent[] {
    return this.sent.map((line) => JSON.parse(line) as WsServerEvent);
  }
}

/** Members per company, changeable during a test. The cookie session is the user id in `x-user`, a bearer token `Bearer <user id>`. */
class FakeAccess implements AccessChecker {
  members: Record<string, Record<string, MemberAccess>> = {
    [ORG_A]: { [ALICE]: { role: 'owner', envScope: null }, [LIMITED]: { role: 'engineer', envScope: [A_STAGE] } },
    [ORG_B]: { [BOB]: { role: 'admin', envScope: null } },
  };
  signedOut = new Set<string>();
  failing = false;
  authCalls = 0;
  subscriptionCalls = 0;
  /** While set, membership reads wait for it (a read that is slow while the access changes). */
  gate: Promise<void> | null = null;
  authenticate(request: AuthRequest, cookieAllowed: boolean): Promise<Caller | null> {
    this.authCalls += 1;
    if (this.failing) return Promise.reject(new Error('database down password=hunter2'));
    const via = wayOf(request, cookieAllowed);
    const user = via === 'bearer' ? String(request.headers.authorization).slice('Bearer '.length) : via === 'session' ? request.headers['x-user'] : undefined;
    if (via === null || typeof user !== 'string' || this.signedOut.has(user)) return Promise.resolve(null);
    return Promise.resolve({ userId: user, via, secondFactor: false });
  }
  async subscription(caller: Caller, orgId: string, envIds: readonly string[]) {
    this.subscriptionCalls += 1;
    if (this.failing) throw new Error('database down');
    if (this.gate !== null) await this.gate;
    return resolveSubscription(orgId, this.members[orgId]?.[caller.userId] ?? null, ENVS[orgId] ?? [], envIds);
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const ev = (orgId: string, envId: string | null, type: WsServerEvent['type'] = 'incident.opened'): WsServerEvent =>
  type === 'schedule.changed'
    ? { type, org_id: orgId, env_id: envId, at: '2026-12-04T10:00:00.000Z', data: { schedule_id: ALICE } }
    : { type: 'incident.opened', org_id: orgId, env_id: envId, at: '2026-12-04T10:00:00.000Z', data: { incident_id: ALICE, number: 1, status: 'triggered', severity: 'critical' } };

let access: FakeAccess;
let hub: RealtimeHub;
let logged: string[];
let now: number;
const noBus = { publish: () => undefined, subscribe: () => () => undefined };

function setup(options: Partial<RealtimeOptions> = {}, callerLimiter?: RateLimiter): void {
  access = new FakeAccess();
  logged = [];
  now = 1_000_000;
  hub = new RealtimeHub(
    {
      access,
      options: { ...DEFAULT_OPTIONS, broadcastSpreadMs: 0, ...options },
      logger: createLogger((_level, line) => logged.push(line)),
      now: () => now,
      ...(callerLimiter === undefined ? {} : { callerLimiter }),
    },
    noBus,
  );
}

async function open(user: string | null, headers: Record<string, string> = {}): Promise<FakeClient> {
  const client = new FakeClient();
  hub.accept(client, {
    auth: { method: 'GET', headers: { ...(user === null ? {} : { 'x-user': user }), ...headers }, params: {}, cookie: () => undefined },
    origin: 'https://app.dozor.run',
    host: 'app.dozor.run',
  });
  await flush();
  return client;
}

async function subscribe(client: FakeClient, orgId: string, envIds: readonly string[]): Promise<void> {
  client.text({ type: 'subscribe', org_id: orgId, env_ids: envIds });
  await flush();
}

beforeEach(() => {
  setup();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('authentication on connect', () => {
  it('a client without a valid session is closed with 4401 and never registered', async () => {
    const client = await open(null);
    expect(client.closedWith).toBe(CLOSE.unauthenticated);
    expect(hub.size).toBe(0);
  });

  it('API tokens and other non-persons are not signed in here (the access check returns null for them)', async () => {
    access.signedOut.add(ALICE);
    expect((await open(ALICE)).closedWith).toBe(CLOSE.unauthenticated);
  });

  it('a cookie session from a foreign origin gets exactly the answer of no credential (4401, no signed-in oracle)', async () => {
    const before = access.authCalls;
    const foreign = new FakeClient();
    hub.accept(foreign, { auth: { method: 'GET', headers: { 'x-user': ALICE, cookie: 'dz_session=x' }, params: {}, cookie: () => undefined }, origin: 'https://evil.example', host: 'app.dozor.run' });
    const anonymous = new FakeClient();
    hub.accept(anonymous, { auth: { method: 'GET', headers: {}, params: {}, cookie: () => undefined }, origin: 'https://evil.example', host: 'app.dozor.run' });
    await flush();
    expect(foreign.closedWith).toBe(CLOSE.unauthenticated);
    expect(anonymous.closedWith).toBe(CLOSE.unauthenticated);
    expect(access.authCalls).toBe(before + 2);
    // One line for the cookie that was ignored, with no field at all (no origin, no person); nothing for the anonymous one.
    expect(logged.map((line) => JSON.parse(line) as { event: string; fields: unknown }).map((r) => [r.event, r.fields])).toEqual([['ws.cookie_origin_refused', {}]]);
    expect(logged.join()).not.toContain('evil');
    expect(logged.join()).not.toContain(ALICE);
  });

  it('a bearer token needs no origin, and a foreign origin does not stop it', async () => {
    for (const origin of [undefined, 'https://evil.example']) {
      const native = new FakeClient();
      hub.accept(native, { auth: { method: 'GET', headers: { authorization: `Bearer ${ALICE}` }, params: {}, cookie: () => undefined }, origin, host: 'app.dozor.run' });
      await flush();
      expect(native.closedWith).toBeNull();
      expect(native.listenerCount('message')).toBe(1);
    }
  });

  it('the way is chosen from the headers: a stale cookie does not hide a valid bearer token', () => {
    const request = (headers: Record<string, string>): AuthRequest => ({ method: 'GET', headers, params: {}, cookie: () => undefined });
    expect(wayOf(request({ authorization: 'Bearer x', cookie: 'dz_session=old' }), true)).toBe('bearer');
    expect(wayOf(request({ authorization: 'bearer x' }), false)).toBe('bearer');
    expect(wayOf(request({ cookie: 'dz_session=x' }), true)).toBe('session');
    expect(wayOf(request({ cookie: 'dz_session=x' }), false)).toBeNull();
    expect(wayOf(request({ authorization: 'Basic eDp5' }), false)).toBeNull();
  });

  it('a failing check closes with 1011 and logs no secret', async () => {
    access.failing = true;
    const client = await open(ALICE);
    expect(client.closedWith).toBe(CLOSE.internal);
    expect(logged.join('\n')).toContain('ws.access_check_failed');
    expect(logged.join('\n')).not.toContain('hunter2');
  });

  it('a message sent before the authentication finished is handled after it, in order', async () => {
    const client = new FakeClient();
    hub.accept(client, { auth: { method: 'GET', headers: { 'x-user': ALICE }, params: {}, cookie: () => undefined }, origin: 'https://app.dozor.run', host: 'app.dozor.run' });
    client.text({ type: 'subscribe', org_id: ORG_A, env_ids: [A_PROD] });
    await flush();
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(client.events()).toHaveLength(1);
  });
});

describe('isolation by company and environment', () => {
  it('a client can never subscribe to a company it is not a member of: 4403, and nothing of it is delivered', async () => {
    const bob = await open(BOB);
    await subscribe(bob, ORG_A, [A_PROD]);
    expect(bob.closedWith).toBe(CLOSE.forbidden);
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(bob.sent).toEqual([]);
    expect(hub.companies).toBe(0);
  });

  it('a company that does not exist gets the same answer as a foreign one', async () => {
    const alice = await open(ALICE);
    await subscribe(alice, '0190a5b0-0000-7000-8000-0000000000ff', []);
    expect(alice.closedWith).toBe(CLOSE.forbidden);
  });

  it('events of one company never reach the subscribers of another', async () => {
    const alice = await open(ALICE);
    const bob = await open(BOB);
    await subscribe(alice, ORG_A, [A_PROD, A_STAGE]);
    await subscribe(bob, ORG_B, [B_PROD]);
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    hub.dispatch({ kind: 'event', event: ev(ORG_B, B_PROD) });
    hub.dispatch({ kind: 'event', event: ev(ORG_B, null, 'schedule.changed') });
    expect(alice.events().map((e) => e.org_id)).toEqual([ORG_A]);
    expect(bob.events().map((e) => e.org_id)).toEqual([ORG_B, ORG_B]);
  });

  it('a member limited to some environments never receives events of the others, even when it asks for them', async () => {
    const limited = await open(LIMITED);
    await subscribe(limited, ORG_A, [A_PROD, A_STAGE]);
    expect(limited.closedWith).toBeNull();
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_STAGE) });
    hub.dispatch({ kind: 'event', event: ev(ORG_A, null) });
    hub.dispatch({ kind: 'event', event: ev(ORG_A, null, 'schedule.changed') });
    expect(limited.events().map((e) => [e.type, e.env_id])).toEqual([
      ['incident.opened', A_STAGE],
      ['schedule.changed', null],
    ]);
  });

  it('an unlimited member receives only the environments it subscribed to', async () => {
    const alice = await open(ALICE);
    await subscribe(alice, ORG_A, [A_STAGE]);
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_STAGE) });
    expect(alice.events().map((e) => e.env_id)).toEqual([A_STAGE]);
  });

  it('unsubscribe stops the events of that company', async () => {
    const alice = await open(ALICE);
    await subscribe(alice, ORG_A, [A_PROD]);
    alice.text({ type: 'unsubscribe', org_id: ORG_A });
    await flush();
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(alice.sent).toEqual([]);
    expect(hub.companies).toBe(0);
  });

  it('a removed member is closed with 4403 on accessChanged; a narrowed scope applies without closing', async () => {
    const alice = await open(ALICE);
    const limited = await open(LIMITED);
    await subscribe(alice, ORG_A, [A_PROD, A_STAGE]);
    await subscribe(limited, ORG_A, [A_PROD, A_STAGE]);
    access.members[ORG_A] = { [ALICE]: { role: 'viewer', envScope: [A_PROD] } };
    hub.dispatch({ kind: 'access', orgId: ORG_A, userId: null });
    await flush();
    expect(limited.closedWith).toBe(CLOSE.forbidden);
    expect(alice.closedWith).toBeNull();
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_STAGE) });
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(alice.events().map((e) => e.env_id)).toEqual([A_PROD]);
  });

  it('accessChanged for one person rechecks only that person; a session that ended closes with 4401', async () => {
    const alice = await open(ALICE);
    const bob = await open(BOB);
    await subscribe(alice, ORG_A, []);
    await subscribe(bob, ORG_B, []);
    access.signedOut.add(ALICE);
    const before = access.authCalls;
    hub.dispatch({ kind: 'access', orgId: ORG_A, userId: ALICE });
    await flush();
    expect(alice.closedWith).toBe(CLOSE.unauthenticated);
    expect(bob.closedWith).toBeNull();
    expect(access.authCalls).toBe(before + 1);
  });
});

describe('session ended and access races', () => {
  it('sessionEnded rechecks every connection of the person, also one that never subscribed, and nobody else', async () => {
    const subscribed = await open(ALICE);
    const idle = await open(ALICE);
    const bob = await open(BOB);
    await subscribe(subscribed, ORG_A, [A_PROD]);
    access.signedOut.add(ALICE);
    hub.dispatch({ kind: 'session', userId: ALICE });
    await flush();
    expect(subscribed.closedWith).toBe(CLOSE.unauthenticated);
    expect(idle.closedWith).toBe(CLOSE.unauthenticated);
    expect(bob.closedWith).toBeNull();
  });

  it('a session that ends while the connection is still signing in is checked again once it is ready', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const original = access.authenticate.bind(access);
    let first = true;
    access.authenticate = async (request, cookieAllowed) => {
      const result = await original(request, cookieAllowed);
      if (first) {
        first = false;
        await slow;
      }
      return result;
    };
    const client = new FakeClient();
    hub.accept(client, { auth: { method: 'GET', headers: { 'x-user': ALICE }, params: {}, cookie: () => undefined }, origin: 'https://app.dozor.run', host: 'app.dozor.run' });
    await flush();
    access.signedOut.add(ALICE);
    hub.dispatch({ kind: 'session', userId: ALICE });
    release();
    await flush();
    expect(client.closedWith).toBe(CLOSE.unauthenticated);
  });

  it('an access change during the read of a subscription is not missed: the connection rechecks at once', async () => {
    const limited = await open(LIMITED);
    let release: () => void = () => undefined;
    access.gate = new Promise<void>((resolve) => (release = resolve));
    limited.text({ type: 'subscribe', org_id: ORG_A, env_ids: [A_STAGE] });
    await flush();
    // The read has started with the old membership; the member is removed and the company broadcast goes out meanwhile.
    access.members[ORG_A] = { [ALICE]: { role: 'owner', envScope: null } };
    hub.dispatch({ kind: 'access', orgId: ORG_A, userId: null });
    access.gate = null;
    release();
    await flush();
    expect(limited.closedWith).toBe(CLOSE.forbidden);
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_STAGE) });
    expect(limited.sent).toEqual([]);
  });

  it('a company-wide access change spreads the rechecks over the window instead of all at once', async () => {
    vi.useFakeTimers();
    setup({ broadcastSpreadMs: 1000 });
    const clients: FakeClient[] = [];
    for (let i = 0; i < 20; i += 1) {
      const client = await open(i % 2 === 0 ? ALICE : LIMITED);
      await subscribe(client, ORG_A, []);
      clients.push(client);
    }
    access.members[ORG_A] = {};
    const random = vi.spyOn(Math, 'random');
    clients.forEach((_, i) => random.mockReturnValueOnce(i / 20));
    hub.dispatch({ kind: 'access', orgId: ORG_A, userId: null });
    random.mockRestore();
    await flush();
    expect(clients.filter((c) => c.closedWith !== null).length).toBe(0);
    vi.advanceTimersByTime(500);
    await flush();
    const half = clients.filter((c) => c.closedWith !== null).length;
    expect(half).toBeGreaterThan(5);
    expect(half).toBeLessThan(15);
    vi.advanceTimersByTime(500);
    await flush();
    expect(clients.every((c) => c.closedWith === CLOSE.forbidden)).toBe(true);
  });

  it('the access checks of a process are limited in flight, the rest wait in order', async () => {
    const limit = new ConcurrencyLimit(2);
    const releases: (() => void)[] = [];
    const order: number[] = [];
    const runs = [0, 1, 2, 3, 4].map((i) =>
      limit.run(async () => {
        order.push(i);
        await new Promise<void>((resolve) => releases.push(resolve));
        return i;
      }),
    );
    await flush();
    expect(order).toEqual([0, 1]);
    expect(limit.inFlight).toBe(2);
    expect(limit.queued).toBe(3);
    releases[0]?.();
    await flush();
    expect(order).toEqual([0, 1, 2]);
    expect(limit.inFlight).toBe(2);
    for (let i = 1; i < 5; i += 1) {
      releases[i]?.();
      await flush();
    }
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4]);
    expect(limit.inFlight).toBe(0);
    await expect(limit.run(() => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(limit.inFlight).toBe(0);
  });
});

describe('round 3: queueing, pruning, spread timers', () => {
  it('a subscribe that waits for an access check longer than the subscribe timeout is not closed with 4408', async () => {
    vi.useFakeTimers();
    setup({ subscribeTimeoutMs: 100 });
    const client = await open(ALICE);
    let release: () => void = () => undefined;
    access.gate = new Promise<void>((resolve) => (release = resolve));
    client.text({ type: 'subscribe', org_id: ORG_A, env_ids: [A_PROD] });
    await flush();
    vi.advanceTimersByTime(500);
    expect(client.closedWith).toBeNull();
    access.gate = null;
    release();
    await flush();
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(client.events()).toHaveLength(1);
    // Leaving the last company arms the timer again.
    client.text({ type: 'unsubscribe', org_id: ORG_A });
    await flush();
    vi.advanceTimersByTime(100);
    expect(client.closedWith).toBe(CLOSE.subscribeTimeout);
  });

  it('the waiting queue is capped (ChecksQueueFull) and skips the waiters of closed connections', async () => {
    const limit = new ConcurrencyLimit(1, 2);
    let release: () => void = () => undefined;
    const ran: string[] = [];
    const first = limit.run(() => new Promise<void>((resolve) => (release = resolve)));
    let gone = false;
    const waitingGone = limit.run(() => Promise.resolve(ran.push('gone')), { cancelled: () => gone });
    const waitingLive = limit.run(() => Promise.resolve(ran.push('live')));
    await expect(limit.run(() => Promise.resolve(ran.push('third')))).rejects.toBeInstanceOf(ChecksQueueFull);
    // A closed connection frees its place in the queue at once.
    gone = true;
    const fourth = limit.run(() => Promise.resolve(ran.push('fourth')));
    await expect(waitingGone).rejects.toBeInstanceOf(CheckCancelled);
    await expect(limit.run(() => Promise.resolve(0), { cancelled: () => true })).rejects.toBeInstanceOf(CheckCancelled);
    release();
    await Promise.all([first, waitingLive, fourth]);
    expect(ran).toEqual(['live', 'fourth']);
    expect(limit.inFlight).toBe(0);
    expect(limit.queued).toBe(0);
  });

  it('a full check queue closes the connection with 1013 (it retries later); a cancelled check closes and logs nothing', async () => {
    const original = access.subscription.bind(access);
    access.subscription = () => Promise.reject(new ChecksQueueFull());
    const full = await open(ALICE);
    await subscribe(full, ORG_A, []);
    expect(full.closedWith).toBe(CLOSE.tryLater);
    expect(logged.some((line) => line.includes('ws.checks_queue_full'))).toBe(true);
    access.subscription = original;
    const before = logged.length;
    const cancelled = await open(BOB);
    access.subscription = () => Promise.reject(new CheckCancelled());
    await subscribe(cancelled, ORG_B, []);
    expect(logged.length).toBe(before);
  });

  it('access generations are pruned after the recheck interval, and a pruned company still triggers the recheck it needs', () => {
    setup({ recheckIntervalMs: 1000 });
    hub.dispatch({ kind: 'access', orgId: ORG_A, userId: null });
    const seen = hub.generation(ORG_A);
    const unknown = hub.generation(ORG_B);
    expect(hub.generations).toBe(1);
    now += 2000;
    hub.dispatch({ kind: 'access', orgId: ORG_B, userId: null });
    expect(hub.generations).toBe(1);
    // ORG_A is forgotten; it reports the floor, never a value below one handed out before.
    expect(hub.generation(ORG_A)).toBeGreaterThanOrEqual(seen);
    expect(hub.generation(ORG_B)).not.toBe(unknown);
  });

  it('recheckAll (after a gap in the feed) rechecks every connection, spread over the window', async () => {
    vi.useFakeTimers();
    setup({ broadcastSpreadMs: 1000 });
    const alice = await open(ALICE);
    const aliceIdle = await open(ALICE);
    const bob = await open(BOB);
    const limited = await open(LIMITED);
    await subscribe(alice, ORG_A, []);
    await subscribe(bob, ORG_B, []);
    await subscribe(limited, ORG_A, [A_STAGE]);
    access.signedOut.add(ALICE);
    access.members[ORG_B] = {};
    const before = access.authCalls;
    hub.recheckAll();
    expect(hub.spreadPending).toBe(4);
    await flush();
    expect([alice, aliceIdle, bob].map((c) => c.closedWith)).toEqual([null, null, null]);
    vi.advanceTimersByTime(1000);
    await flush();
    expect([alice.closedWith, aliceIdle.closedWith, bob.closedWith, limited.closedWith]).toEqual([CLOSE.unauthenticated, CLOSE.unauthenticated, CLOSE.forbidden, null]);
    expect(access.authCalls).toBe(before + 4);
    expect(hub.spreadPending).toBe(0);
  });

  it('recheckAll changes every access generation: a subscription read in flight is checked again when it completes', async () => {
    vi.useFakeTimers();
    setup({ broadcastSpreadMs: 10_000 });
    const limited = await open(LIMITED);
    const untouched = hub.generation(ORG_B);
    // The first read sees the membership, then is slow to come back.
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const original = access.subscription.bind(access);
    let first = true;
    access.subscription = async (caller, orgId, envIds) => {
      const result = await original(caller, orgId, envIds);
      if (first) {
        first = false;
        await slow;
      }
      return result;
    };
    limited.text({ type: 'subscribe', org_id: ORG_A, env_ids: [A_STAGE] });
    await flush();
    // Meanwhile the membership is removed, and the message about it was lost in the gap.
    delete access.members[ORG_A]?.[LIMITED];
    hub.recheckAll();
    expect(hub.generation(ORG_B)).not.toBe(untouched);
    release();
    await flush();
    await flush();
    // Closed long before its spread recheck (10 s) would run.
    expect(limited.closedWith).toBe(CLOSE.forbidden);
  });

  it('keeps at most one pending spread recheck per connection, and drops it when the connection closes', async () => {
    vi.useFakeTimers();
    setup({ broadcastSpreadMs: 1000 });
    const a = await open(ALICE);
    const b = await open(LIMITED);
    await subscribe(a, ORG_A, []);
    await subscribe(b, ORG_A, []);
    for (let i = 0; i < 5; i += 1) hub.dispatch({ kind: 'access', orgId: ORG_A, userId: null });
    expect(hub.spreadPending).toBe(2);
    a.close(1000);
    expect(hub.spreadPending).toBe(1);
    const calls = access.authCalls;
    vi.advanceTimersByTime(1000);
    await flush();
    expect(access.authCalls).toBe(calls + 1);
    expect(hub.spreadPending).toBe(0);
  });
});

describe('limits', () => {
  it('a malformed, unknown or binary message closes with 1008', async () => {
    for (const bad of ['not json', '{"type":"subscribe"}', JSON.stringify({ type: 'subscribe', org_id: ORG_A, env_ids: [], extra: 1 }), '{"type":"hello"}']) {
      const client = await open(ALICE);
      client.text(bad);
      await flush();
      expect(client.closedWith, bad).toBe(CLOSE.policy);
    }
    const binary = await open(ALICE);
    binary.emit('message', Buffer.from('{}'), true);
    expect(binary.closedWith).toBe(CLOSE.policy);
    expect(parseClientMessage(new ArrayBuffer(2))).toBeNull();
  });

  it('more than 100 environments in one subscribe is refused by the contract', async () => {
    const client = await open(ALICE);
    const many = Array.from({ length: 101 }, (_, i) => `0190a5b0-0000-7000-8000-${String(i).padStart(12, '0')}`);
    await subscribe(client, ORG_A, many);
    expect(client.closedWith).toBe(CLOSE.policy);
  });

  it('too many messages in the window close with 1008; a new window starts over', async () => {
    setup({ messageLimit: { limit: 3, windowMs: 1000 } });
    const client = await open(ALICE);
    for (let i = 0; i < 3; i += 1) await subscribe(client, ORG_A, []);
    expect(client.closedWith).toBeNull();
    now += 1000;
    for (let i = 0; i < 3; i += 1) await subscribe(client, ORG_A, []);
    expect(client.closedWith).toBeNull();
    await subscribe(client, ORG_A, []);
    expect(client.closedWith).toBe(CLOSE.policy);
  });

  it('messages piling up while the access is checked close with 1008', async () => {
    setup({ maxQueuedMessages: 2 });
    const client = await open(ALICE);
    for (let i = 0; i < 4; i += 1) client.text({ type: 'subscribe', org_id: ORG_A, env_ids: [] });
    expect(client.closedWith).toBe(CLOSE.policy);
  });

  it('too many companies on one connection close with 1008', async () => {
    setup({ maxOrgsPerConnection: 1 });
    access.members[ORG_B] = { [ALICE]: { role: 'viewer', envScope: null } };
    const client = await open(ALICE);
    await subscribe(client, ORG_A, []);
    await subscribe(client, ORG_A, [A_PROD]);
    expect(client.closedWith).toBeNull();
    await subscribe(client, ORG_B, []);
    expect(client.closedWith).toBe(CLOSE.policy);
  });

  it('connections above the limit of a person or of the process close with 1013', async () => {
    setup({ maxConnectionsPerUser: 2, maxConnections: 3 });
    const first = await open(ALICE);
    await open(ALICE);
    expect((await open(ALICE)).closedWith).toBe(CLOSE.tryLater);
    first.close(1000);
    expect((await open(ALICE)).closedWith).toBeNull();
    await open(BOB);
    expect((await open(BOB)).closedWith).toBe(CLOSE.tryLater);
  });

  it('the caller limit of the foundation counts each connection', async () => {
    setup({}, new RateLimiter({ limit: 1, windowMs: 60_000 }));
    expect((await open(ALICE)).closedWith).toBeNull();
    expect((await open(ALICE)).closedWith).toBe(CLOSE.tryLater);
  });

  it('a slow reader is closed with 1013 (it reconnects and refetches) and terminated if it does not drain', async () => {
    vi.useFakeTimers();
    setup({ highWaterBytes: 100, slowCloseGraceMs: 50 });
    const slow = await open(ALICE);
    const fast = await open(ALICE);
    await subscribe(slow, ORG_A, [A_PROD]);
    await subscribe(fast, ORG_A, [A_PROD]);
    slow.bufferedAmount = 101;
    // ws keeps the socket in CLOSING while the queued data drains; the fake stays "open" to show the terminate
    slow.close = function (code?: number) {
      this.closedWith = code ?? 1005;
    };
    hub.dispatch({ kind: 'event', event: ev(ORG_A, A_PROD) });
    expect(slow.closedWith).toBe(CLOSE.tryLater);
    expect(slow.sent).toEqual([]);
    expect(fast.events()).toHaveLength(1);
    expect(logged.join('\n')).toContain('ws.slow_reader');
    vi.advanceTimersByTime(50);
    expect(slow.terminated).toBe(true);
  });
});

describe('timers', () => {
  it('pings; a client that did not answer the previous ping is terminated', async () => {
    vi.useFakeTimers();
    setup({ pingIntervalMs: 100 });
    const answering = await open(ALICE);
    const silent = await open(BOB);
    vi.advanceTimersByTime(100);
    expect(answering.pings).toBe(1);
    answering.emit('pong');
    vi.advanceTimersByTime(100);
    expect(answering.terminated).toBe(false);
    expect(silent.terminated).toBe(true);
    expect(hub.size).toBe(1);
  });

  it('a connection without a subscription is closed with 4408', async () => {
    vi.useFakeTimers();
    setup({ subscribeTimeoutMs: 100 });
    const idle = await open(ALICE);
    const busy = await open(BOB);
    await subscribe(busy, ORG_B, []);
    vi.advanceTimersByTime(100);
    expect(idle.closedWith).toBe(CLOSE.subscribeTimeout);
    expect(busy.closedWith).toBeNull();
  });

  it('the periodic recheck closes a connection whose member was removed', async () => {
    vi.useFakeTimers();
    setup({ recheckIntervalMs: 1000 });
    const bob = await open(BOB);
    await subscribe(bob, ORG_B, [B_PROD]);
    access.members[ORG_B] = {};
    vi.advanceTimersByTime(1250);
    await flush();
    expect(bob.closedWith).toBe(CLOSE.forbidden);
  });

  it('stop closes every connection with 1001 and empties the index', async () => {
    const alice = await open(ALICE);
    await subscribe(alice, ORG_A, [A_PROD]);
    expect(hub.companies).toBe(1);
    hub.stop();
    expect(hub.companies).toBe(0);
    expect(alice.closedWith).toBe(CLOSE.goingAway);
    expect(hub.size).toBe(0);
  });
});

describe('originAllowed', () => {
  it('same host by default, an explicit list otherwise; no origin, "null" and garbage are refused', () => {
    expect(originAllowed('same-host', 'https://app.dozor.run', 'app.dozor.run')).toBe(true);
    expect(originAllowed('same-host', 'https://app.dozor.run:8443', 'app.dozor.run:8443')).toBe(true);
    // the scheme counts: a page on plain http (or another port) of the same host is another origin
    expect(originAllowed('same-host', 'http://app.dozor.run', 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', 'https://app.dozor.run:8443', 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', 'http://127.0.0.1:5173', '127.0.0.1:5173')).toBe(true);
    expect(originAllowed('same-host', 'http://localhost:5173', 'localhost:5173')).toBe(true);
    expect(originAllowed('same-host', 'https://app.dozor.run', 'app.dozor.run/evil')).toBe(false);
    expect(originAllowed('same-host', 'https://evil.example', 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', undefined, 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', 'null', 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', 'not a url', 'app.dozor.run')).toBe(false);
    expect(originAllowed('same-host', 'https://app.dozor.run', undefined)).toBe(false);
    expect(originAllowed(['https://dozor.run'], 'https://dozor.run', 'api.internal')).toBe(true);
    expect(originAllowed(['https://dozor.run'], 'https://app.dozor.run', 'app.dozor.run')).toBe(false);
  });
});
