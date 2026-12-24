// T-478: the person paged about an incident (T-471 sightOf) gets its live events outside their environments; other limited members do
// not; unlimited members are unchanged. The hub, connections and the paged delivery with a fake socket, access and page lookup; the
// statement itself against the database: cluster.integration.ts.
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { createLogger } from '../../app/logger.ts';
import type { AuthRequest } from '../../app/index.ts';
import { type AccessChecker, type Caller, wayOf } from './access.ts';
import type { WsClient } from './connection.ts';
import { RealtimeHub } from './hub.ts';
import { PagedDelivery, type PagedLookup, pageDueBy, pairKey } from './paged.ts';
import { type MemberAccess, resolveSubscription } from './policy.ts';
import { DEFAULT_OPTIONS } from './protocol.ts';

const ORG = '0190a5b0-0000-7000-8000-00000000000a';
const OTHER_ORG = '0190a5b0-0000-7000-8000-00000000000b';
const PROD = '0190a5b0-0000-7000-8000-0000000000a1';
const DEV = '0190a5b0-0000-7000-8000-0000000000a2';
const ARCHIVED = '0190a5b0-0000-7000-8000-0000000000a3';
const OTHER_PROD = '0190a5b0-0000-7000-8000-0000000000b1';
const OWNER = '0190a5b0-0000-7000-8000-0000000000c1';
const PAGED = '0190a5b0-0000-7000-8000-0000000000c2';
const DEV_TOO = '0190a5b0-0000-7000-8000-0000000000c3';
const OTHER_PAGED = '0190a5b0-0000-7000-8000-0000000000c4';
const INCIDENT = '0190a5b0-0000-7000-8000-0000000000d1';
const SECOND = '0190a5b0-0000-7000-8000-0000000000d2';
const ENVS: Record<string, readonly string[]> = { [ORG]: [PROD, DEV], [OTHER_ORG]: [OTHER_PROD] };

class FakeClient extends EventEmitter implements WsClient {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.close();
  }
  ping(): void {}
  text(value: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(value)), false);
  }
  got(): [string, string | null, number][] {
    return this.sent.map((line) => {
      const event = JSON.parse(line) as WsServerEvent;
      return [event.type, event.env_id, 'number' in event.data ? event.data.number : -1];
    });
  }
}

class FakeAccess implements AccessChecker {
  members: Record<string, Record<string, MemberAccess>> = {
    [ORG]: {
      [OWNER]: { role: 'owner', envScope: null },
      [PAGED]: { role: 'engineer', envScope: [DEV] },
      [DEV_TOO]: { role: 'engineer', envScope: [DEV] },
    },
    [OTHER_ORG]: { [OTHER_PAGED]: { role: 'engineer', envScope: [] } },
  };
  authenticate(request: AuthRequest, cookieAllowed: boolean): Promise<Caller | null> {
    const via = wayOf(request, cookieAllowed);
    const user = request.headers['x-user'];
    if (via === null || typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ userId: user, via, secondFactor: false });
  }
  subscription(caller: Caller, orgId: string, envIds: readonly string[]) {
    return Promise.resolve(resolveSubscription(orgId, this.members[orgId]?.[caller.userId] ?? null, ENVS[orgId] ?? [], envIds));
  }
}

/** Pages as rows of incident_pages: (company, incident, person, at). Records every question. */
class FakeLookup implements PagedLookup {
  pages: { orgId: string; incidentId: string; userId: string; at: number }[] = [];
  calls: { orgId: string; incidentIds: string[]; userIds: string[]; dueBy: Date | null }[] = [];
  failing = false;
  gate: Promise<void> | null = null;
  async paged(orgId: string, incidentIds: readonly string[], userIds: readonly string[], dueBy: Date | null): Promise<ReadonlySet<string>> {
    this.calls.push({ orgId, incidentIds: [...incidentIds].sort(), userIds: [...userIds].sort(), dueBy });
    if (this.gate !== null) await this.gate;
    if (this.failing) throw new Error('database down password=hunter2');
    return new Set(
      this.pages
        .filter((p) => p.orgId === orgId && incidentIds.includes(p.incidentId) && userIds.includes(p.userId) && (dueBy === null || p.at <= dueBy.getTime()))
        .map((p) => pairKey(p.incidentId, p.userId)),
    );
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const incidentEvent = (envId: string | null, number: number, incidentId = INCIDENT, orgId = ORG): WsServerEvent => ({
  type: 'incident.acked',
  org_id: orgId,
  env_id: envId,
  at: '2026-12-24T10:00:00.000Z',
  data: { incident_id: incidentId, number, status: 'acknowledged', severity: 'critical' },
});

let access: FakeAccess;
let lookup: FakeLookup;
let paged: PagedDelivery;
let hub: RealtimeHub;
let logged: string[];
let now: number;

function setup(params: { pages: 'rung' | 'planned' } = { pages: 'rung' }, maxWaiting?: number): void {
  access = new FakeAccess();
  lookup = new FakeLookup();
  logged = [];
  now = Date.parse('2026-12-24T10:00:00.000Z');
  const logger = createLogger((_level, line) => logged.push(line));
  paged = new PagedDelivery(lookup, logger, () => now, params, maxWaiting);
  hub = new RealtimeHub({ access, options: { ...DEFAULT_OPTIONS, broadcastSpreadMs: 0 }, logger, now: () => now, paged }, { publish: () => undefined, subscribe: () => () => undefined });
}

async function subscribed(user: string, envIds: readonly string[], orgId = ORG): Promise<FakeClient> {
  const client = new FakeClient();
  hub.accept(client, { auth: { method: 'GET', headers: { 'x-user': user }, params: {}, cookie: () => undefined }, origin: 'https://app.dozor.dev', host: 'app.dozor.dev' });
  await flush();
  client.text({ type: 'subscribe', org_id: orgId, env_ids: envIds });
  await flush();
  return client;
}

const page = (userId: string, incidentId = INCIDENT, at = now - 60_000, orgId = ORG): void => {
  lookup.pages.push({ orgId, incidentId, userId, at });
};

beforeEach(() => {
  setup();
});

describe('the paged person gets the live events of their incident outside their environments (T-478)', () => {
  it('a paged limited member receives the incident events; another limited member does not; the owner is unchanged', async () => {
    const owner = await subscribed(OWNER, [PROD, DEV]);
    const pagedOne = await subscribed(PAGED, [PROD, DEV]);
    const devToo = await subscribed(DEV_TOO, [PROD, DEV]);
    page(PAGED);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    hub.dispatch({ kind: 'event', event: incidentEvent(DEV, 2) });
    hub.dispatch({ kind: 'event', event: { type: 'incident.event', org_id: ORG, env_id: PROD, at: '2026-12-24T10:00:00.000Z', data: { incident_id: INCIDENT, event_id: SECOND, event_type: 'ack' } } });
    await flush();
    expect(owner.got()).toEqual([
      ['incident.acked', PROD, 1],
      ['incident.acked', DEV, 2],
      ['incident.event', PROD, -1],
    ]);
    expect(pagedOne.got()).toEqual([
      ['incident.acked', DEV, 2],
      ['incident.acked', PROD, 1],
      ['incident.event', PROD, -1],
    ]);
    expect(devToo.got()).toEqual([['incident.acked', DEV, 2]]);
    // One statement for the batch: both limited people and the incident, never one per event or per connection.
    expect(lookup.calls).toEqual([{ orgId: ORG, incidentIds: [INCIDENT], userIds: [DEV_TOO, PAGED].sort(), dueBy: new Date(now) }]);
  });

  it('only the incident of the page: another incident of the same environment, and other events, stay out', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1, SECOND) });
    hub.dispatch({ kind: 'event', event: { type: 'service.state', org_id: ORG, env_id: PROD, at: '2026-12-24T10:00:00.000Z', data: { service_id: SECOND, state: 'critical' } } });
    hub.dispatch({ kind: 'event', event: { type: 'check.result', org_id: ORG, env_id: PROD, at: '2026-12-24T10:00:00.000Z', data: { check_id: SECOND, location: 'x', ok: false, latency_ms: null, status: null } } });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 2) });
    await flush();
    expect(pagedOne.got()).toEqual([['incident.acked', PROD, 2]]);
  });

  it('a page whose time has not come opens nothing yet (ALERTED_ACCESS_PARAMS rung); it does once it rang', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED, INCIDENT, now + 60_000);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    expect(pagedOne.got()).toEqual([]);
    now += 120_000;
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 2) });
    await flush();
    expect(pagedOne.got()).toEqual([['incident.acked', PROD, 2]]);
  });

  it("'planned' counts every recorded page; the parameter is checked", async () => {
    setup({ pages: 'planned' });
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED, INCIDENT, now + 60_000);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    expect(pagedOne.got()).toEqual([['incident.acked', PROD, 1]]);
    expect(lookup.calls[0]?.dueBy).toBeNull();
    expect(() => pageDueBy({ pages: 'later' as 'rung' }, now)).toThrow('rung or planned');
  });

  it('a page found is remembered by the subscription: later events ask nothing, until a recheck reads it again', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 2) });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 3) });
    await flush();
    expect(pagedOne.got().map(([, , n]) => n)).toEqual([1, 2, 3]);
    expect(lookup.calls).toHaveLength(1);
    hub.dispatch({ kind: 'access', orgId: ORG, userId: PAGED });
    await flush();
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 4) });
    await flush();
    expect(pagedOne.got().map(([, , n]) => n)).toEqual([1, 2, 3, 4]);
    expect(lookup.calls).toHaveLength(2);
  });

  it('a page that comes later is seen by the next event (a negative answer is not kept)', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    page(PAGED);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 2) });
    await flush();
    expect(pagedOne.got()).toEqual([['incident.acked', PROD, 2]]);
  });

  it('events waiting for their pages are batched per company and keep their order for every connection', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    const elsewhere = await subscribed(OTHER_PAGED, [], OTHER_ORG);
    page(PAGED);
    page(PAGED, SECOND);
    page(OTHER_PAGED, INCIDENT, now - 1, OTHER_ORG);
    let open: () => void = () => undefined;
    lookup.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    // The first statement is in flight: these wait and go together.
    for (let n = 2; n <= 5; n += 1) hub.dispatch({ kind: 'event', event: incidentEvent(PROD, n, n % 2 === 0 ? SECOND : INCIDENT) });
    hub.dispatch({ kind: 'event', event: incidentEvent(OTHER_PROD, 6, INCIDENT, OTHER_ORG) });
    await flush();
    expect(paged.waiting).toBe(5);
    lookup.gate = null;
    open();
    await flush();
    expect(pagedOne.got().map(([, , n]) => n)).toEqual([1, 2, 3, 4, 5]);
    expect(elsewhere.got().map(([, , n]) => n)).toEqual([6]);
    expect(lookup.calls.map((c) => [c.orgId, c.incidentIds])).toEqual([
      [ORG, [INCIDENT]],
      [ORG, [SECOND]],
      [OTHER_ORG, [INCIDENT]],
    ]);
  });

  it('a page never opens an archived environment, another company, or an event without environment', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    hub.dispatch({ kind: 'event', event: incidentEvent(ARCHIVED, 1) });
    hub.dispatch({ kind: 'event', event: incidentEvent(null, 2) });
    hub.dispatch({ kind: 'event', event: incidentEvent(OTHER_PROD, 3, INCIDENT, OTHER_ORG) });
    await flush();
    expect(pagedOne.got()).toEqual([]);
    expect(lookup.calls).toEqual([]);
  });

  it('a subscription dropped while the pages are read gets nothing', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    let open: () => void = () => undefined;
    lookup.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    pagedOne.text({ type: 'unsubscribe', org_id: ORG });
    await flush();
    open();
    await flush();
    expect(pagedOne.got()).toEqual([]);
  });

  it('a failed read fails closed: logged without its content, nothing delivered through a page, the next event asks again', async () => {
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    lookup.failing = true;
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    hub.dispatch({ kind: 'event', event: incidentEvent(DEV, 2) });
    await flush();
    expect(pagedOne.got()).toEqual([['incident.acked', DEV, 2]]);
    expect(logged.join('\n')).toContain('ws.paged_lookup_failed');
    expect(logged.join('\n')).not.toContain('hunter2');
    lookup.failing = false;
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 3) });
    await flush();
    expect(pagedOne.got().map(([, , n]) => n)).toEqual([2, 3]);
  });

  it('the waiting events are capped: more are dropped and counted, never queued without end', async () => {
    setup({ pages: 'rung' }, 2);
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    let open: () => void = () => undefined;
    lookup.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    for (let n = 2; n <= 5; n += 1) hub.dispatch({ kind: 'event', event: incidentEvent(PROD, n) });
    expect(paged.waiting).toBe(2);
    expect(logged.join('\n')).toContain('ws.paged_queue_full');
    lookup.gate = null;
    open();
    await flush();
    expect(pagedOne.got().map(([, , n]) => n)).toEqual([1, 2, 3]);
  });

  it('a hub without a paged delivery delivers by environments only, as before', async () => {
    const plain = new RealtimeHub({ access, options: { ...DEFAULT_OPTIONS, broadcastSpreadMs: 0 }, logger: createLogger(() => undefined), now: () => now }, { publish: () => undefined, subscribe: () => () => undefined });
    hub = plain;
    const pagedOne = await subscribed(PAGED, [DEV]);
    page(PAGED);
    plain.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    await flush();
    expect(pagedOne.got()).toEqual([]);
    expect(lookup.calls).toEqual([]);
  });

  it('stop drops what waits', async () => {
    await subscribed(PAGED, [DEV]);
    page(PAGED);
    lookup.gate = new Promise<void>(() => undefined);
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 1) });
    hub.dispatch({ kind: 'event', event: incidentEvent(PROD, 2) });
    await flush();
    hub.stop();
    expect(paged.waiting).toBe(0);
  });
});
