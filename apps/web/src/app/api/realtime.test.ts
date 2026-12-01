import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV, FakeChannelHub, FakeLocks, FakeSocket, FakeVisibility, ORG, OTHER_ENV, SERVICE, serviceState } from './fakes';
import { InvalidationBatcher } from './invalidation';
import { queryKey } from './keys';
import { startRealtime, type Realtime } from './realtime';

const scope = { orgId: ORG, envId: ENV } as const;
const keys = {
  services: queryKey(scope, 'services', 'list'),
  incidents: queryKey(scope, 'incidents', 'list'),
  agents: queryKey(scope, 'agents'),
  otherEnvServices: queryKey({ orgId: ORG, envId: OTHER_ENV }, 'services', 'list'),
  companyWide: queryKey({ orgId: ORG, envId: null }, 'services', 'list'),
  otherOrg: queryKey({ orgId: SERVICE, envId: ENV }, 'services', 'list'),
  foreign: ['something-else', ORG, ENV, 'services'],
};

function seededClient(): QueryClient {
  const qc = new QueryClient();
  for (const key of Object.values(keys)) qc.setQueryData(key, { fresh: true });
  return qc;
}

function stale(qc: QueryClient): string[] {
  return Object.entries(keys).flatMap(([name, key]) => (qc.getQueryState(key)?.isInvalidated === true ? [name] : []));
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('InvalidationBatcher', () => {
  it('invalidates only matching org, env (or company-wide) and resource, and only after the window', async () => {
    const qc = seededClient();
    const batcher = new InvalidationBatcher(qc, ORG, 250);
    batcher.add({ resources: new Set(['services']), envId: ENV });
    expect(stale(qc)).toEqual([]);
    await vi.advanceTimersByTimeAsync(250);
    // services of this env and the company-wide key; not another env, not another org, not another resource, not a foreign key root
    expect(stale(qc).sort()).toEqual(['companyWide', 'services']);
  });

  it('an event without an env (company-wide) is stale for every env of the org', async () => {
    const qc = seededClient();
    const batcher = new InvalidationBatcher(qc, ORG, 10);
    batcher.add({ resources: new Set(['services']), envId: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(stale(qc).sort()).toEqual(['companyWide', 'otherEnvServices', 'services']);
  });

  it('merges a burst into one flush and keeps the last resource; "all" wins', async () => {
    const qc = seededClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const batcher = new InvalidationBatcher(qc, ORG, 250);
    batcher.add({ resources: new Set(['services']), envId: ENV });
    await vi.advanceTimersByTimeAsync(100);
    batcher.add({ resources: new Set(['incidents']), envId: ENV });
    await vi.advanceTimersByTimeAsync(150);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(stale(qc).sort()).toEqual(['companyWide', 'incidents', 'services']);
    batcher.add({ resources: 'all', envId: null });
    batcher.add({ resources: new Set(['services']), envId: ENV });
    await vi.advanceTimersByTimeAsync(250);
    expect(stale(qc)).toContain('agents');
    expect(stale(qc)).toContain('otherEnvServices');
    expect(stale(qc)).not.toContain('otherOrg');
    expect(stale(qc)).not.toContain('foreign');
  });

  it('dispose drops what is pending', async () => {
    const qc = seededClient();
    const batcher = new InvalidationBatcher(qc, ORG, 50);
    batcher.add({ resources: 'all', envId: null });
    batcher.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(stale(qc)).toEqual([]);
  });
});

interface Tab {
  qc: QueryClient;
  rt: Realtime;
  visibility: FakeVisibility;
}

describe('startRealtime: events invalidate the right queries', () => {
  it('a service.state event makes services and overview stale in this env, nothing else', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime({
      queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility: new FakeVisibility(), random: () => 0,
      createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    });
    sockets[0]?.open();
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['companyWide', 'services']);
    rt.stop();
  });

  it('an unknown event type invalidates nothing and does not break the connection', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime({
      queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility: new FakeVisibility(),
      createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    });
    sockets[0]?.open();
    sockets[0]?.receive({ type: 'brand.new', org_id: ORG, env_id: ENV, at: '2026-12-01T10:00:00.000Z', data: {} });
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc)).toEqual([]);
    expect(sockets).toHaveLength(1);
    rt.stop();
  });

  it('after a reconnect everything of the org is refetched (events in the gap are lost)', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime({
      queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility: new FakeVisibility(), random: () => 0,
      createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    });
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc)).toEqual([]);
    sockets[0]?.drop();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]?.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['agents', 'companyWide', 'incidents', 'otherEnvServices', 'services']);
    rt.stop();
  });

  it('stop() closes the socket and the channel; later events do nothing', async () => {
    const qc = seededClient();
    const hub = new FakeChannelHub();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime({
      queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility: new FakeVisibility(), createChannel: hub.create,
      createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    });
    sockets[0]?.open();
    rt.stop();
    expect(sockets[0]?.closedWith).toBe(1000);
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc)).toEqual([]);
    rt.stop();
  });
});

describe('startRealtime: several tabs, one socket', () => {
  function tabs(count: number, options: { locks: FakeLocks | undefined; hub: FakeChannelHub; sockets: FakeSocket[] }): Tab[] {
    return Array.from({ length: count }, () => {
      const visibility = new FakeVisibility();
      const qc = seededClient();
      const rt = startRealtime({
        queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility, random: () => 0,
        locks: options.locks, createChannel: options.hub.create, hiddenGraceMs: 60_000,
        createSocket: (u) => { const s = new FakeSocket(u); options.sockets.push(s); return s; },
      });
      return { qc, rt, visibility };
    });
  }

  it('three tabs open exactly one socket; its event invalidates all three caches', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b, c] = tabs(3, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect([a?.rt.isLeader(), b?.rt.isLeader(), c?.rt.isLeader()]).toEqual([true, false, false]);
    sockets[0]?.open();
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    for (const tab of [a, b, c]) expect(stale(tab?.qc ?? new QueryClient()).sort()).toEqual(['companyWide', 'services']);
    for (const tab of [a, b, c]) tab?.rt.stop();
  });

  it('the event is applied once per tab, not twice (no duplicates through the channel)', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    const spyA = vi.spyOn(a?.qc ?? new QueryClient(), 'invalidateQueries');
    const spyB = vi.spyOn(b?.qc ?? new QueryClient(), 'invalidateQueries');
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(spyA).toHaveBeenCalledTimes(1);
    expect(spyB).toHaveBeenCalledTimes(1);
    a?.rt.stop();
    b?.rt.stop();
  });

  it('when the leader tab closes, another tab takes over, opens a socket and refetches everything', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    a?.rt.stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(sockets).toHaveLength(2);
    expect(b?.rt.isLeader()).toBe(true);
    expect(stale(b?.qc ?? new QueryClient()).length).toBeGreaterThan(3);
    b?.rt.stop();
  });

  it('a hidden leader steps down after the grace period; a visible tab takes over', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    a?.visibility.set(true);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(a?.rt.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(a?.rt.isLeader()).toBe(false);
    expect(sockets[0]?.closedWith).toBe(1000);
    expect(b?.rt.isLeader()).toBe(true);
    expect(sockets).toHaveLength(2);
    a?.rt.stop();
    b?.rt.stop();
  });

  it('a hidden tab that comes back before the grace period keeps its socket and refetches nothing', async () => {
    const sockets: FakeSocket[] = [];
    const [a] = tabs(1, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    a?.visibility.set(true);
    await vi.advanceTimersByTimeAsync(30_000);
    a?.visibility.set(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(a?.rt.isLeader()).toBe(true);
    expect(stale(a?.qc ?? new QueryClient())).toEqual([]);
    expect(sockets).toHaveLength(1);
    a?.rt.stop();
  });

  it('a tab that was hidden longer than the grace period refetches everything when it is shown again', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    b?.visibility.set(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(stale(b?.qc ?? new QueryClient())).toEqual([]);
    b?.visibility.set(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(b?.qc ?? new QueryClient()).length).toBeGreaterThan(3);
    a?.rt.stop();
    b?.rt.stop();
  });

  it('a tab that starts hidden does not connect or take the lock', async () => {
    const sockets: FakeSocket[] = [];
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const visibility = new FakeVisibility();
    visibility.hidden = true;
    const qc = seededClient();
    const rt = startRealtime({
      queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility, locks, createChannel: hub.create, hiddenGraceMs: 1000,
      createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(rt.isLeader()).toBe(false);
    rt.stop();
  });

  it('without Web Locks every tab keeps its own socket (documented fallback)', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: undefined, hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    a?.rt.stop();
    b?.rt.stop();
  });

  it('ignores a garbage message on the channel', async () => {
    const hub = new FakeChannelHub();
    const spy = hub.create('dozor-ws:' + ORG);
    const sockets: FakeSocket[] = [];
    const [a] = tabs(1, { locks: new FakeLocks(), hub, sockets });
    await vi.advanceTimersByTimeAsync(0);
    spy.postMessage({ kind: 'invalidate', resources: 5, envId: 1 });
    spy.postMessage('x');
    spy.postMessage(null);
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(a?.qc ?? new QueryClient())).toEqual([]);
    a?.rt.stop();
  });
});
