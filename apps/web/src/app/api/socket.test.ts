import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from './contracts';
import { ENV, FakeSocket, ORG, OTHER_ENV, SERVICE, serviceState } from './fakes';
import { DEFAULT_BACKOFF, SocketClient, backoffDelay } from './socket';

describe('backoffDelay', () => {
  it('grows exponentially, is capped, and stays within [half, full] of the step (jitter)', () => {
    const lo = (n: number) => backoffDelay(n, DEFAULT_BACKOFF, () => 0);
    const hi = (n: number) => backoffDelay(n, DEFAULT_BACKOFF, () => 1);
    expect([lo(0), hi(0)]).toEqual([500, 1000]);
    expect([lo(1), hi(1)]).toEqual([1000, 2000]);
    expect([lo(3), hi(3)]).toEqual([4000, 8000]);
    expect([lo(10), hi(10)]).toEqual([15_000, 30_000]);
    expect(hi(1000)).toBe(30_000);
  });

  it('a random() outside [0,1] or a negative attempt cannot give a nonsense delay', () => {
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 7)).toBe(1000);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => -3)).toBe(500);
    expect(backoffDelay(-5, DEFAULT_BACKOFF, () => Number.NaN)).toBeGreaterThanOrEqual(500);
  });
});

describe('SocketClient', () => {
  let sockets: FakeSocket[];
  let events: ServerEvent[];
  let resyncs: number;
  let statuses: string[];
  let unauth: number;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    events = [];
    resyncs = 0;
    statuses = [];
    unauth = 0;
  });
  afterEach(() => { vi.useRealTimers(); });

  function client(): SocketClient {
    return new SocketClient({
      url: 'ws://x/ws',
      orgId: ORG,
      envIds: [ENV],
      createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s; },
      onEvent: (e) => events.push(e),
      onResync: () => { resyncs += 1; },
      onStatus: (s) => statuses.push(s),
      onUnauthenticated: () => { unauth += 1; },
      random: () => 1,
    });
  }

  it('subscribes to org + env on open', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    expect(JSON.parse(sockets[0]?.sent[0] ?? 'null')).toEqual({ type: 'subscribe', org_id: ORG, env_ids: [ENV] });
    expect(c.getStatus()).toBe('open');
  });

  it('delivers known events of the subscribed org and env', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    sockets[0]?.receive(serviceState());
    sockets[0]?.receive(serviceState({ env_id: null }));
    expect(events.map((e) => e.type)).toEqual(['service.state', 'service.state']);
  });

  it('ignores unknown event types, malformed events, binary frames and events of another org or env', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    sockets[0]?.receive({ type: 'from.the.future', org_id: ORG });
    sockets[0]?.receive({ type: 'service.state', org_id: ORG });
    sockets[0]?.receive('not json');
    sockets[0]?.onmessage?.({ data: new ArrayBuffer(2) });
    sockets[0]?.receive(serviceState({ org_id: SERVICE }));
    sockets[0]?.receive(serviceState({ env_id: OTHER_ENV }));
    expect(events).toEqual([]);
    expect(c.ignored).toBe(4);
    expect(sockets[0]?.closedWith).toBeUndefined();
    sockets[0]?.receive(serviceState());
    expect(events).toHaveLength(1);
  });

  it('reconnects with growing delays and resets the delay after a successful open', () => {
    const c = client();
    c.start();
    sockets[0]?.drop();
    expect(c.getStatus()).toBe('waiting');
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    sockets[1]?.drop();
    vi.advanceTimersByTime(1999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2]?.open();
    sockets[2]?.drop();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(4);
  });

  it('asks for a resync after a reconnect, not after the first open', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    expect(resyncs).toBe(0);
    sockets[0]?.drop();
    vi.advanceTimersByTime(1000);
    sockets[1]?.open();
    expect(resyncs).toBe(1);
    expect(JSON.parse(sockets[1]?.sent[0] ?? 'null')).toMatchObject({ type: 'subscribe' });
  });

  it('a first open that follows failed attempts also resyncs: events of the gap were missed', () => {
    const c = client();
    c.start();
    sockets[0]?.drop();
    vi.advanceTimersByTime(1000);
    sockets[1]?.open();
    expect(resyncs).toBe(1);
  });

  it('stop() cancels the pending reconnect and ignores late events of the old socket', () => {
    const c = client();
    c.start();
    const first = sockets[0];
    first?.open();
    first?.drop();
    c.stop();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    first?.receive(serviceState());
    expect(events).toEqual([]);
    expect(c.getStatus()).toBe('idle');
  });

  it('stop() closes an open socket normally and a second start() works', () => {
    const c = client();
    c.start();
    const first = sockets[0];
    c.stop();
    expect(first?.closedWith).toBe(1000);
    c.start();
    expect(sockets).toHaveLength(2);
  });

  it('a session-gone close code stops reconnecting and reports it once', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    sockets[0]?.drop(4401);
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(1);
    expect(unauth).toBe(1);
    expect(c.getStatus()).toBe('idle');
  });

  it('start() twice does not open two sockets', () => {
    const c = client();
    c.start();
    c.start();
    expect(sockets).toHaveLength(1);
  });

  it('an error event alone does not reconnect twice (the close drives it)', () => {
    const c = client();
    c.start();
    sockets[0]?.onerror?.();
    sockets[0]?.drop();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
  });
});
