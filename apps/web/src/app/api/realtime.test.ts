import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV, FakeChannelHub, FakeLocks, FakeSocket, FakeVisibility, ORG, OTHER_ENV, SERVICE, serviceState } from './fakes';
import { InvalidationBatcher } from './invalidation';
import { queryKey } from './keys';
import { linkOf, realtimeName, startRealtime, type LinkState, type Realtime, type RealtimeOptions } from './realtime';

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

function seed(qc: QueryClient): void {
  for (const key of Object.values(keys)) qc.setQueryData(key, { fresh: true });
}

function seededClient(): QueryClient {
  const qc = new QueryClient();
  seed(qc);
  return qc;
}

function stale(qc: QueryClient): string[] {
  return Object.entries(keys).flatMap(([name, key]) => (qc.getQueryState(key)?.isInvalidated === true ? [name] : []));
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** The refetch that every open triggers (events of the gap) is not what these tests look at: let it happen, then start clean. */
async function afterOpenResync(qcs: QueryClient[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(300);
  for (const qc of qcs) seed(qc);
}

describe('InvalidationBatcher', () => {
  it('invalidates only matching org, env (or company-wide) and resource, and only after the window', async () => {
    const qc = seededClient();
    const batcher = new InvalidationBatcher(qc, ORG, 250);
    batcher.add({ resources: new Set(['services']), envId: ENV });
    expect(stale(qc)).toEqual([]);
    await vi.advanceTimersByTimeAsync(250);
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

  it('a high-volume event waits the long window; a normal event that arrives later pulls the flush forward', async () => {
    const qc = seededClient();
    const batcher = new InvalidationBatcher(qc, ORG, 250, 3000);
    batcher.add({ resources: new Set(['services']), envId: ENV, slow: true });
    await vi.advanceTimersByTimeAsync(2900);
    expect(stale(qc)).toEqual([]);
    batcher.add({ resources: new Set(['incidents']), envId: ENV });
    await vi.advanceTimersByTimeAsync(250);
    expect(stale(qc).sort()).toEqual(['companyWide', 'incidents', 'services']);
  });
});

// C2: with an event every 100 ms and an API that needs 400 ms, the old batcher cancelled the running refetch at every flush:
// 17 started, 16 aborted, 0 completed, the screen never changed.
describe('a steady stream of events does not starve the refetch (real QueryClient, an active observer, a slow queryFn)', () => {
  function observed(durationMs: number) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    const stats = { started: 0, aborted: 0, completed: 0, version: 0 };
    const observer = new QueryObserver(qc, {
      queryKey: keys.services,
      queryFn: ({ signal }) =>
        new Promise<{ version: number }>((resolve) => {
          stats.started += 1;
          const timer = setTimeout(() => { stats.completed += 1; stats.version += 1; resolve({ version: stats.version }); }, durationMs);
          signal.addEventListener('abort', () => { stats.aborted += 1; clearTimeout(timer); });
        }),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    return { qc, stats, observer, unsubscribe };
  }

  it('refetches complete while events keep coming, and nothing is aborted', async () => {
    const { qc, stats, observer, unsubscribe } = observed(400);
    await vi.advanceTimersByTimeAsync(400);
    expect(stats.completed).toBe(1);
    const batcher = new InvalidationBatcher(qc, ORG, 250, 3000);
    for (let t = 0; t < 6000; t += 100) {
      batcher.add({ resources: new Set(['services']), envId: ENV });
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(stats.aborted).toBe(0);
    expect(stats.completed).toBeGreaterThanOrEqual(5);
    expect(observer.getCurrentResult().data).toEqual({ version: stats.completed });
    batcher.dispose();
    unsubscribe();
  });

  it('an event that arrives while a fetch runs still causes ONE more fetch afterwards (that fetch may have read older data)', async () => {
    const { qc, stats, unsubscribe } = observed(400);
    await vi.advanceTimersByTimeAsync(400);
    const batcher = new InvalidationBatcher(qc, ORG, 100, 3000);
    batcher.add({ resources: new Set(['services']), envId: ENV });
    await vi.advanceTimersByTimeAsync(100);
    expect(stats.started).toBe(2);
    // the second fetch is running; a new event comes in the middle of it
    batcher.add({ resources: new Set(['services']), envId: ENV });
    await vi.advanceTimersByTimeAsync(100);
    expect(stats.started).toBe(2);
    expect(stats.aborted).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    // the first refetch, the one the event interrupted nothing of, and ONE trailing refetch for the event that came mid-fetch
    expect(stats.started).toBe(3);
    expect(stats.completed).toBe(3);
    batcher.dispose();
    unsubscribe();
  });

  it('check.result events are applied lazily: five seconds of them cost two fetches, not twenty', async () => {
    const { qc, stats, unsubscribe } = observed(50);
    await vi.advanceTimersByTimeAsync(50);
    const batcher = new InvalidationBatcher(qc, ORG, 250, 3000);
    for (let t = 0; t < 5000; t += 100) {
      batcher.add({ resources: new Set(['services']), envId: ENV, slow: true });
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(stats.started - 1).toBeLessThanOrEqual(3);
    batcher.dispose();
    unsubscribe();
  });
});

function base(qc: QueryClient, sockets: FakeSocket[], extra: Partial<RealtimeOptions> = {}): RealtimeOptions {
  return {
    queryClient: qc, orgId: ORG, envIds: [ENV], url: 'ws://x', visibility: new FakeVisibility(), random: () => 0,
    createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; },
    ...extra,
  };
}

describe('startRealtime: events invalidate the right queries', () => {
  it('a service.state event makes services stale in this env and the company-wide key, nothing else', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets));
    sockets[0]?.open();
    await afterOpenResync([qc]);
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['companyWide', 'services']);
    rt.stop();
  });

  it('an unknown event type invalidates nothing and does not break the connection', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets));
    sockets[0]?.open();
    await afterOpenResync([qc]);
    sockets[0]?.receive({ type: 'brand.new', org_id: ORG, env_id: ENV, at: '2026-12-01T10:00:00.000Z', data: {} });
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc)).toEqual([]);
    expect(sockets).toHaveLength(1);
    rt.stop();
  });

  // CHANGED (was: "after the first open nothing is stale"): data is loaded before the socket opens, so the first open must resync.
  it('the very first open refetches everything: an incident opened between the data load and the socket open must show', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets));
    await vi.advanceTimersByTimeAsync(1500);
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['agents', 'companyWide', 'incidents', 'otherEnvServices', 'services']);
    rt.stop();
  });

  it('after a reconnect everything of the org is refetched again (events in the gap are lost)', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets, { resyncMinMs: 1000 }));
    sockets[0]?.open();
    await afterOpenResync([qc]);
    expect(stale(qc)).toEqual([]);
    sockets[0]?.drop();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]?.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['agents', 'companyWide', 'incidents', 'otherEnvServices', 'services']);
    rt.stop();
  });

  // I3: a server that accepts and closes in a loop must not make every tab refetch everything on every connection.
  it('resyncs are throttled: a flapping connection costs one full refetch per interval, and the last request is not lost', async () => {
    const qc = seededClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets, { resyncMinMs: 10_000 }));
    // random() = 0 gives the delays 500, 1000, 2000, 4000, 8000 ms between the six connections (about 15.5 s in all)
    const delays = [500, 1000, 2000, 4000, 8000, 0];
    for (let i = 0; i < 6; i += 1) {
      sockets[i]?.open();
      sockets[i]?.drop();
      await vi.advanceTimersByTimeAsync(delays[i] ?? 0);
    }
    expect(sockets).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(40_000);
    // six opens, but only: the first at once, one delayed to the end of its interval, and the last one's own request
    expect(spy.mock.calls.length).toBe(3);
    expect(stale(qc).length).toBeGreaterThan(0);
    rt.stop();
  });

  it('stop() closes the socket and the channel; later events do nothing', async () => {
    const qc = seededClient();
    const hub = new FakeChannelHub();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets, { createChannel: hub.create }));
    sockets[0]?.open();
    await afterOpenResync([qc]);
    rt.stop();
    expect(sockets[0]?.closedWith).toBe(1000);
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc)).toEqual([]);
    rt.stop();
  });

  // CHANGED (was: "the socket stays stopped"): a socket that stayed stopped while the tab kept the lock left EVERY tab of the browser
  // without live updates until a reload, with nothing on screen saying so.
  it('a refusal is handed to the owner, the tab lets go of the lock, and retries slowly with jitter (not at once, not never)', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const onRejected = vi.fn();
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const rt = startRealtime(base(qc, sockets, { onRejected, locks, createChannel: hub.create, refusalRetryMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    sockets[0]?.drop(4403);
    expect(onRejected).toHaveBeenCalledTimes(1);
    expect(rt.isLeader()).toBe(false);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(sockets).toHaveLength(1);
    // random() = 0 gives the shortest retry: half of 60 s
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(2);
    expect(rt.isLeader()).toBe(true);
    rt.stop();
  });

  it('while one tab is refused another tab can take the lock and keep the browser live', async () => {
    const sockets: FakeSocket[] = [];
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const a = startRealtime(base(seededClient(), sockets, { locks, createChannel: hub.create, refusalRetryMs: 600_000 }));
    const b = startRealtime(base(seededClient(), sockets, { locks, createChannel: hub.create }));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isLeader()).toBe(true);
    sockets[0]?.open();
    sockets[0]?.drop(1008);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.isLeader()).toBe(false);
    expect(b.isLeader()).toBe(true);
    expect(sockets).toHaveLength(2);
    a.stop();
    b.stop();
  });

  it('the retry count survives a restart of the connection (the environment list changed): the delay keeps growing', async () => {
    const sockets: FakeSocket[] = [];
    const refusals = { count: 0 };
    const first = startRealtime(base(seededClient(), sockets, { refusals, refusalRetryMs: 10_000 }));
    sockets[0]?.open();
    sockets[0]?.drop(4403);
    expect(refusals.count).toBe(1);
    first.stop();
    const second = startRealtime(base(seededClient(), sockets, { refusals, refusalRetryMs: 10_000 }));
    sockets[1]?.open();
    sockets[1]?.drop(4403);
    expect(refusals.count).toBe(2);
    // the second refusal waits 20 s (x0.5 with random 0 = 10 s), not 10 s (5 s): the counter was not reset
    await vi.advanceTimersByTimeAsync(9000);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sockets).toHaveLength(3);
    second.stop();
  });

  it('the retry delay is capped (5 minutes) however many refusals there were', async () => {
    const sockets: FakeSocket[] = [];
    const refusals = { count: 40 };
    const rt = startRealtime(base(seededClient(), sockets, { refusals, refusalRetryMs: 60_000, random: () => 1 }));
    sockets[0]?.open();
    sockets[0]?.drop(4403);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(2);
    rt.stop();
  });

  // R2-8: after a deploy every client reconnects at once and every tab asks for the full refetch
  it('the full refetch after an open waits a random time (0-3 s), it is not immediate', async () => {
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime(base(qc, sockets, { random: () => 0.9 }));
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(2500);
    expect(stale(qc)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stale(qc).length).toBeGreaterThan(3);
    rt.stop();
  });
});

interface Tab {
  qc: QueryClient;
  rt: Realtime;
  visibility: FakeVisibility;
}

describe('linkOf', () => {
  it('open is live, waiting is down, idle is unknown, connecting says nothing', () => {
    expect([linkOf('open'), linkOf('waiting'), linkOf('idle'), linkOf('connecting')]).toEqual(['live', 'down', 'unknown', null]);
  });
});

describe('startRealtime: several tabs, one socket', () => {
  function tabs(count: number, options: { locks: FakeLocks | undefined; hub: FakeChannelHub; sockets: FakeSocket[]; envIds?: string[] }): Tab[] {
    return Array.from({ length: count }, () => {
      const visibility = new FakeVisibility();
      const qc = seededClient();
      const rt = startRealtime({
        ...base(qc, options.sockets, { visibility }),
        envIds: options.envIds ?? [ENV],
        locks: options.locks, createChannel: options.hub.create, hiddenGraceMs: 60_000,
      });
      return { qc, rt, visibility };
    });
  }

  // T-483: the live favicon of every tab shows the link of the ONE socket
  it('the link state reaches the tabs without a socket, and a tab that comes later asks for it', async () => {
    const sockets: FakeSocket[] = [];
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const seen: LinkState[][] = [[], [], []];
    const start = (i: number) => startRealtime({ ...base(seededClient(), sockets, { visibility: new FakeVisibility() }), locks, createChannel: hub.create, onLink: (l) => { seen[i]?.push(l); } });
    const a = start(0);
    const b = start(1);
    await vi.advanceTimersByTimeAsync(0);
    expect([a.isLeader(), b.isLeader()]).toEqual([true, false]);
    sockets[0]?.open();
    expect(seen[0]?.at(-1)).toBe('live');
    expect(seen[1]?.at(-1)).toBe('live');
    sockets[0]?.drop();
    expect(seen[0]?.at(-1)).toBe('down');
    expect(seen[1]?.at(-1)).toBe('down');
    const c = start(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[2]).toEqual(['down']);
    // the leader goes: the others hear "nobody knows" until the next leader tells its own
    a.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[2]?.at(-1)).not.toBe('down');
    b.stop();
    c.stop();
  });

  it('three tabs open exactly one socket; its event invalidates all three caches', async () => {
    const sockets: FakeSocket[] = [];
    const all = tabs(3, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    const [a, b, c] = all;
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect([a?.rt.isLeader(), b?.rt.isLeader(), c?.rt.isLeader()]).toEqual([true, false, false]);
    sockets[0]?.open();
    await afterOpenResync(all.map((t) => t.qc));
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    for (const tab of all) expect(stale(tab.qc).sort()).toEqual(['companyWide', 'services']);
    for (const tab of all) tab.rt.stop();
  });

  // C1: the leader used to subscribe only to ITS tab's environment, so a tab on another environment never got an update.
  it('tab A on production (leader) and tab B on staging: one socket subscribed to BOTH environments, and an event of staging reaches B', async () => {
    const sockets: FakeSocket[] = [];
    const all = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets, envIds: [ENV, OTHER_ENV] });
    const [a, b] = all;
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    sockets[0]?.open();
    expect(JSON.parse(sockets[0]?.sent[0] ?? 'null')).toEqual({ type: 'subscribe', org_id: ORG, env_ids: [ENV, OTHER_ENV] });
    await afterOpenResync(all.map((t) => t.qc));
    sockets[0]?.receive(serviceState({ env_id: OTHER_ENV }));
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(b?.qc ?? new QueryClient())).toContain('otherEnvServices');
    expect(stale(a?.qc ?? new QueryClient())).toContain('otherEnvServices');
    expect(stale(b?.qc ?? new QueryClient())).not.toContain('services');
    a?.rt.stop();
    b?.rt.stop();
  });

  it('the event is applied once per tab, not twice (no duplicates through the channel)', async () => {
    const sockets: FakeSocket[] = [];
    const all = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    const [a, b] = all;
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    await afterOpenResync(all.map((t) => t.qc));
    const spyA = vi.spyOn(a?.qc ?? new QueryClient(), 'invalidateQueries');
    const spyB = vi.spyOn(b?.qc ?? new QueryClient(), 'invalidateQueries');
    sockets[0]?.receive(serviceState());
    await vi.advanceTimersByTimeAsync(300);
    expect(spyA).toHaveBeenCalledTimes(1);
    expect(spyB).toHaveBeenCalledTimes(1);
    a?.rt.stop();
    b?.rt.stop();
  });

  it('when the leader tab closes, another tab takes over; its socket open refetches everything', async () => {
    const sockets: FakeSocket[] = [];
    const [a, b] = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    await afterOpenResync([a?.qc ?? new QueryClient(), b?.qc ?? new QueryClient()]);
    a?.rt.stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(sockets).toHaveLength(2);
    expect(b?.rt.isLeader()).toBe(true);
    // the new socket is not open yet: nothing is refetched BEFORE it opens (that would be a refetch of data older than the gap)
    expect(stale(b?.qc ?? new QueryClient())).toEqual([]);
    sockets[1]?.open();
    await vi.advanceTimersByTimeAsync(11_000);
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
    await afterOpenResync([a?.qc ?? new QueryClient()]);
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
    const all = tabs(2, { locks: new FakeLocks(), hub: new FakeChannelHub(), sockets });
    const [a, b] = all;
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    await afterOpenResync(all.map((t) => t.qc));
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
    const rt = startRealtime({ ...base(seededClient(), sockets, { visibility }), locks, createChannel: hub.create, hiddenGraceMs: 1000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(rt.isLeader()).toBe(false);
    expect(sockets).toHaveLength(0);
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
    const spy = hub.create(realtimeName(ORG, [ENV]));
    const sockets: FakeSocket[] = [];
    const [a] = tabs(1, { locks: new FakeLocks(), hub, sockets });
    await vi.advanceTimersByTimeAsync(0);
    spy.postMessage({ kind: 'invalidate', resources: 5, envId: 1, slow: false });
    spy.postMessage({ kind: 'invalidate', resources: 'all' });
    spy.postMessage({ kind: 'other', resources: 'all', envId: null });
    spy.postMessage('x');
    spy.postMessage(null);
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(a?.qc ?? new QueryClient())).toEqual([]);
    a?.rt.stop();
  });
});

// I9 and minor 8, 9: nothing in the live connection may take the panel down or leave the tab without updates for good.
describe('startRealtime survives failures', () => {
  it('a lock call that fails falls back to an own socket and reports the error', async () => {
    const sockets: FakeSocket[] = [];
    const errors: unknown[] = [];
    const locks = { request: () => Promise.reject(new Error('locks are broken')) };
    const rt = startRealtime({ ...base(seededClient(), sockets), locks, createChannel: new FakeChannelHub().create, onError: (e) => errors.push(e) });
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(sockets).toHaveLength(1);
    expect(rt.isLeader()).toBe(true);
    rt.stop();
  });

  it('a socket constructor that throws is reported and the tab keeps trying (it is not left a "leader" without a socket)', async () => {
    let attempts = 0;
    const sockets: FakeSocket[] = [];
    const errors: unknown[] = [];
    const rt = startRealtime({
      ...base(seededClient(), sockets, { onError: (e) => errors.push(e) }),
      createSocket: (u) => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('blocked');
        const s = new FakeSocket(u);
        sockets.push(s);
        return s;
      },
    });
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);
    rt.stop();
  });

  it('stop() right after a start while the lock is taken leaves no waiting request behind', async () => {
    const locks = new FakeLocks();
    const sockets: FakeSocket[] = [];
    const first = startRealtime({ ...base(seededClient(), sockets), locks });
    await vi.advanceTimersByTimeAsync(0);
    const second = startRealtime({ ...base(seededClient(), sockets), locks });
    second.stop();
    await vi.advanceTimersByTimeAsync(0);
    first.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(second.isLeader()).toBe(false);
  });
});

describe('names of the lock and the channel (R2-3, minor 8)', () => {
  it('tabs that know different environment lists do not share a leader, so one cannot starve the other', async () => {
    const sockets: FakeSocket[] = [];
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const a = startRealtime({ ...base(seededClient(), sockets), envIds: [ENV, OTHER_ENV], locks, createChannel: hub.create });
    const b = startRealtime({ ...base(seededClient(), sockets), envIds: [ENV], locks, createChannel: hub.create });
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isLeader()).toBe(true);
    expect(b.isLeader()).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(JSON.parse(sockets[0]?.sent[0] ?? 'null')).toBeNull();
    sockets[0]?.open();
    sockets[1]?.open();
    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toMatchObject({ env_ids: [ENV, OTHER_ENV] });
    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toMatchObject({ env_ids: [ENV] });
    a.stop();
    b.stop();
  });

  it('the same list in another order is the same name (one leader)', async () => {
    const sockets: FakeSocket[] = [];
    const locks = new FakeLocks();
    const hub = new FakeChannelHub();
    const a = startRealtime({ ...base(seededClient(), sockets), envIds: [ENV, OTHER_ENV], locks, createChannel: hub.create });
    const b = startRealtime({ ...base(seededClient(), sockets), envIds: [OTHER_ENV, ENV], locks, createChannel: hub.create });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(a.isLeader() !== b.isLeader()).toBe(true);
    a.stop();
    b.stop();
  });

  it('the names carry a version, the org and the sorted list', () => {
    expect(realtimeName('o1', ['b', 'a'])).toBe('dozor-ws-v1:o1:a,b');
  });

  // R2-4 / m3: only a tab that is COMING BACK to the company missed anything while it queues behind another leader
  it('a tab that comes back to the company (resyncWhenQueued) and queues behind another leader refetches once; a cold-start follower does not', async () => {
    for (const comingBack of [true, false]) {
      const sockets: FakeSocket[] = [];
      const locks = new FakeLocks();
      const hub = new FakeChannelHub();
      const leader = startRealtime(base(seededClient(), sockets, { locks, createChannel: hub.create }));
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]?.open();
      // the leader's own resync is over before the other tab appears: what follows is only what THIS tab asks for itself
      await vi.advanceTimersByTimeAsync(5000);
      const qc = seededClient();
      const follower = startRealtime(base(qc, sockets, { locks, createChannel: hub.create, resyncWhenQueued: comingBack }));
      await vi.advanceTimersByTimeAsync(0);
      expect(follower.isLeader()).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(stale(qc).length > 3, `comingBack=${String(comingBack)}`).toBe(comingBack);
      leader.stop();
      follower.stop();
    }
  });

  it('a channel message without the optional "slow" is an ordinary message; a message with a wrong "slow" is ignored', async () => {
    const hub = new FakeChannelHub();
    const qc = seededClient();
    const sockets: FakeSocket[] = [];
    const rt = startRealtime({ ...base(qc, sockets), createChannel: hub.create });
    const other = hub.create(realtimeName(ORG, [ENV]));
    other.postMessage({ kind: 'invalidate', resources: ['services'], envId: ENV });
    await vi.advanceTimersByTimeAsync(300);
    expect(stale(qc).sort()).toEqual(['companyWide', 'services']);
    seed(qc);
    other.postMessage({ kind: 'invalidate', resources: ['services'], envId: ENV, slow: 'yes' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(stale(qc)).toEqual([]);
    rt.stop();
  });
});

// m4 and m5
describe('the retry after a refusal', () => {
  it('respects visibility: a hidden tab does not connect when the retry comes due, it waits until it is shown', async () => {
    const sockets: FakeSocket[] = [];
    const visibility = new FakeVisibility();
    const rt = startRealtime({ ...base(seededClient(), sockets, { visibility, refusalRetryMs: 10_000, hiddenGraceMs: 600_000 }) });
    sockets[0]?.open();
    sockets[0]?.drop(4403);
    visibility.set(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(rt.isLeader()).toBe(false);
    visibility.set(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets).toHaveLength(2);
    rt.stop();
  });

  it('a tab shown again BEFORE the retry is due does not connect early (the slow retry is not bypassed)', async () => {
    const sockets: FakeSocket[] = [];
    const visibility = new FakeVisibility();
    const rt = startRealtime({ ...base(seededClient(), sockets, { visibility, refusalRetryMs: 60_000, hiddenGraceMs: 600_000 }) });
    sockets[0]?.open();
    sockets[0]?.drop(4403);
    visibility.set(true);
    visibility.set(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets).toHaveLength(2);
    rt.stop();
  });

  it('the refusal counter starts over once a connection has stayed open (m5), and not before', async () => {
    const sockets: FakeSocket[] = [];
    const refusals = { count: 3 };
    const rt = startRealtime(base(seededClient(), sockets, { refusals, stableMs: 20_000 }));
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(refusals.count).toBe(3);
    await vi.advanceTimersByTimeAsync(1500);
    expect(refusals.count).toBe(0);
    rt.stop();
  });

  it('a connection that is refused again before it was stable keeps the count growing', async () => {
    const sockets: FakeSocket[] = [];
    const refusals = { count: 2 };
    const rt = startRealtime(base(seededClient(), sockets, { refusals, stableMs: 20_000, refusalRetryMs: 1000 }));
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(5000);
    sockets[0]?.drop(4403);
    expect(refusals.count).toBe(3);
    rt.stop();
  });
});
