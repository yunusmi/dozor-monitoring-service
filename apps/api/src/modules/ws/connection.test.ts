// The protocol of one connection and the hub, with a fake socket and a fake access check: limits, isolation, heartbeat, rechecks,
// backpressure. The real sockets and Nest: gateway.test.ts.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { createLogger } from '../../app/logger.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import type { AccessChecker, Caller } from './access.ts';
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

/** Members per company, changeable during a test; the session is the user id in a header. */
class FakeAccess implements AccessChecker {
  members: Record<string, Record<string, MemberAccess>> = {
    [ORG_A]: { [ALICE]: { role: 'owner', envScope: null }, [LIMITED]: { role: 'engineer', envScope: [A_STAGE] } },
    [ORG_B]: { [BOB]: { role: 'admin', envScope: null } },
  };
  signedOut = new Set<string>();
  failing = false;
  authCalls = 0;
  subscriptionCalls = 0;
  authenticate(request: { headers: Record<string, unknown> }): Promise<Caller | null> {
    this.authCalls += 1;
    if (this.failing) return Promise.reject(new Error('database down password=hunter2'));
    const user = request.headers['x-user'];
    if (typeof user !== 'string' || this.signedOut.has(user)) return Promise.resolve(null);
    const via = request.headers['x-via'] === 'bearer' ? 'bearer' : 'session';
    return Promise.resolve({ userId: user, via });
  }
  subscription(caller: Caller, orgId: string, envIds: readonly string[]) {
    this.subscriptionCalls += 1;
    if (this.failing) return Promise.reject(new Error('database down'));
    return Promise.resolve(resolveSubscription(orgId, this.members[orgId]?.[caller.userId] ?? null, ENVS[orgId] ?? [], envIds));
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
      options: { ...DEFAULT_OPTIONS, ...options },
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
    origin: 'https://app.dozor.dev',
    host: 'app.dozor.dev',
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

  it('a cookie session from a foreign origin is refused (1008); a bearer token needs no origin', async () => {
    const client = new FakeClient();
    hub.accept(client, { auth: { method: 'GET', headers: { 'x-user': ALICE }, params: {}, cookie: () => undefined }, origin: 'https://evil.example', host: 'app.dozor.dev' });
    await flush();
    expect(client.closedWith).toBe(CLOSE.policy);
    const native = new FakeClient();
    hub.accept(native, { auth: { method: 'GET', headers: { 'x-user': ALICE, 'x-via': 'bearer' }, params: {}, cookie: () => undefined }, origin: undefined, host: 'app.dozor.dev' });
    await flush();
    expect(native.closedWith).toBeNull();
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
    hub.accept(client, { auth: { method: 'GET', headers: { 'x-user': ALICE }, params: {}, cookie: () => undefined }, origin: 'https://app.dozor.dev', host: 'app.dozor.dev' });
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
    expect(originAllowed('same-host', 'https://app.dozor.dev', 'app.dozor.dev')).toBe(true);
    expect(originAllowed('same-host', 'https://app.dozor.dev:8443', 'app.dozor.dev:8443')).toBe(true);
    expect(originAllowed('same-host', 'https://evil.example', 'app.dozor.dev')).toBe(false);
    expect(originAllowed('same-host', undefined, 'app.dozor.dev')).toBe(false);
    expect(originAllowed('same-host', 'null', 'app.dozor.dev')).toBe(false);
    expect(originAllowed('same-host', 'not a url', 'app.dozor.dev')).toBe(false);
    expect(originAllowed('same-host', 'https://app.dozor.dev', undefined)).toBe(false);
    expect(originAllowed(['https://dozor.dev'], 'https://dozor.dev', 'api.internal')).toBe(true);
    expect(originAllowed(['https://dozor.dev'], 'https://app.dozor.dev', 'app.dozor.dev')).toBe(false);
  });
});
