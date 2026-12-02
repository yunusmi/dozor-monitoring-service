import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from './contracts';
import { ENV, FakeSocket, ORG, OTHER_ENV, SERVICE, serviceState } from './fakes';
import { DEFAULT_BACKOFF, MIN_RECONNECT_MS, STABLE_OPEN_MS, SocketClient, backoffDelay } from './socket';

describe('backoffDelay', () => {
  it('grows exponentially, is capped, and stays within [half, full] of the step (jitter)', () => {
    const lo = (n: number) => backoffDelay(n, DEFAULT_BACKOFF, () => 0);
    const hi = (n: number) => backoffDelay(n, DEFAULT_BACKOFF, () => 1);
    // R2-8: the first delay is anywhere in 0-10 s (full jitter, at least MIN_RECONNECT_MS), not 0.5-1 s: after a deploy every client
    // is disconnected at the same moment
    expect([lo(0), hi(0)]).toEqual([MIN_RECONNECT_MS, 10_000]);
    expect([lo(1), hi(1)]).toEqual([MIN_RECONNECT_MS, 20_000]);
    expect([lo(3), hi(3)]).toEqual([MIN_RECONNECT_MS, 60_000]);
    expect([lo(10), hi(10)]).toEqual([MIN_RECONNECT_MS, 60_000]);
    expect(hi(1000)).toBe(60_000);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 0.5)).toBe(5000);
  });

  it('a random() outside [0,1] or a negative attempt cannot give a nonsense delay', () => {
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 7)).toBe(10_000);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => -3)).toBe(MIN_RECONNECT_MS);
    expect(backoffDelay(-5, DEFAULT_BACKOFF, () => Number.NaN)).toBe(10_000);
  });
});

describe('SocketClient', () => {
  let sockets: FakeSocket[];
  let events: ServerEvent[];
  let resyncs: number;
  let statuses: string[];
  let rejected: number;
  let errors: unknown[];

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    events = [];
    resyncs = 0;
    statuses = [];
    rejected = 0;
    errors = [];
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
      onRejected: () => { rejected += 1; },
      onError: (e) => errors.push(e),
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

  it('reconnects with growing delays', () => {
    const c = client();
    c.start();
    sockets[0]?.drop();
    expect(c.getStatus()).toBe('waiting');
    vi.advanceTimersByTime(9999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    sockets[1]?.drop();
    vi.advanceTimersByTime(19_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
  });

  // CHANGED (was: "resets the delay after a successful open"): a server that accepts and then closes at once, in a loop (1013,
  // a deploy, a rejected subscribe), made the old client reconnect every second forever. The delay now starts over only after the
  // connection has STAYED open for stableMs.
  it('an open that is closed again at once does not reset the delay; one that stays open for the stable period does', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    sockets[0]?.drop();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
    sockets[1]?.open();
    sockets[1]?.drop();
    vi.advanceTimersByTime(19_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2]?.open();
    sockets[2]?.drop();
    vi.advanceTimersByTime(39_999);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);
    sockets[3]?.open();
    vi.advanceTimersByTime(STABLE_OPEN_MS);
    sockets[3]?.drop();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(5);
  });

  // CHANGED (was: "asks for a resync after a reconnect, not after the first open"): data is loaded BEFORE the socket opens, so
  // anything that happened in between is unknown after the very first open too.
  it('asks for a resync after EVERY open, the first one included', () => {
    const c = client();
    c.start();
    sockets[0]?.open();
    expect(resyncs).toBe(1);
    sockets[0]?.drop();
    vi.advanceTimersByTime(10_000);
    sockets[1]?.open();
    expect(resyncs).toBe(2);
    expect(JSON.parse(sockets[1]?.sent[0] ?? 'null')).toMatchObject({ type: 'subscribe' });
  });

  it('a first open that follows failed attempts also resyncs: events of the gap were missed', () => {
    const c = client();
    c.start();
    sockets[0]?.drop();
    vi.advanceTimersByTime(10_000);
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

  // CHANGED (was: "a session-gone close code ... reports onUnauthenticated"): 1008 and 4403 mean "refused for this org or env", not
  // "no session"; the owner re-probes the session instead of signing the account out.
  it('the refusal codes 1008, 4401 and 4403 stop reconnecting and report a refusal once (no sign-out)', () => {
    for (const code of [1008, 4401, 4403]) {
      rejected = 0;
      sockets = [];
      const c = client();
      c.start();
      sockets[0]?.open();
      sockets[0]?.drop(code);
      vi.advanceTimersByTime(120_000);
      expect(sockets, String(code)).toHaveLength(1);
      expect(rejected, String(code)).toBe(1);
      expect(c.getStatus()).toBe('idle');
    }
  });

  it('other close codes (1006, 1013, 1001) keep reconnecting', () => {
    for (const code of [1006, 1013, 1001]) {
      sockets = [];
      const c = client();
      c.start();
      sockets[0]?.drop(code);
      vi.advanceTimersByTime(10_000);
      expect(sockets, String(code)).toHaveLength(2);
      c.stop();
    }
  });

  it('a createSocket that throws is reported and the reconnect goes on (it does not end the client)', () => {
    let attempts = 0;
    const c = new SocketClient({
      url: 'ws://x/ws', orgId: ORG, envIds: [ENV], random: () => 1, onEvent: () => undefined, onResync: () => undefined,
      onError: (e) => errors.push(e),
      createSocket: (url) => {
        attempts += 1;
        if (attempts < 3) throw new SyntaxError('bad url');
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    c.start();
    expect(errors).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(errors).toHaveLength(2);
    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(1);
    expect(c.getStatus()).toBe('connecting');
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
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
  });
});
