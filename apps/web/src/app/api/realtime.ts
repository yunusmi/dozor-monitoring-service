// Live updates: ONE WebSocket per browser, however many tabs of the panel are open.
//
// Choice (documented because it is a trade-off): the tab that holds the Web Lock `dozor-ws:<org>` is the LEADER. Only the leader
// opens the socket; it forwards "what became stale" over a BroadcastChannel and the other tabs invalidate their own query caches.
// The leader subscribes to EVERY environment the user may see in that company (the caller passes them all), not to its own tab's
// environment: another tab may show another environment and has no socket of its own.
// Why not a socket per tab: N tabs = N subscriptions and N times the server load for the same events, and every tab would
// refetch the same data. Why not SharedWorker: not available on Android Chrome / some mobile browsers.
// A hidden tab keeps the socket for `hiddenGraceMs`, then steps down (closes the socket, releases the lock) so that a background
// tab does not hold a connection; another visible tab takes over. When a tab becomes visible again after the grace period, or a
// connection (re)opens, everything is refetched, because events in the gap are lost. Resyncs are throttled so that a server that
// accepts and closes in a loop cannot make every tab refetch everything every few seconds.
// Without Web Locks (old browsers) or when the lock call fails, a tab keeps its own socket: correct, only less efficient.
import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from './contracts';
import { InvalidationBatcher, isHighVolume, resourcesForEvent, type Invalidation } from './invalidation';
import { SocketClient, type SocketLike, type SocketStatus } from './socket';

export interface LockManagerLike {
  /** `ifAvailable`: the callback gets null at once when somebody holds the lock. `signal`: abandons the wait. */
  request(name: string, options: { readonly signal: AbortSignal } | { readonly ifAvailable: true }, callback: (lock: unknown) => Promise<unknown>): Promise<unknown>;
}

export interface ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export interface VisibilityLike {
  isHidden(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface RealtimeOptions {
  queryClient: QueryClient;
  orgId: string;
  /** All environments of the company that this user may see. */
  envIds: readonly string[];
  url: string;
  createSocket: (url: string) => SocketLike;
  locks?: LockManagerLike | undefined;
  createChannel?: ((name: string) => ChannelLike) | undefined;
  visibility: VisibilityLike;
  hiddenGraceMs?: number;
  batchWindowMs?: number;
  slowWindowMs?: number;
  resyncMinMs?: number;
  stableMs?: number;
  /** Up to this long a (re)connection waits before it asks for the full refetch (0-3 s): after a deploy every tab would otherwise refetch at once. */
  resyncJitterMs?: number;
  /**
   * Counts the refusals of the server (close 1008/4401/4403) and survives a restart of this connection (the owner restarts it when
   * the environment list changes), so that the slow retry keeps growing instead of starting over.
   */
  refusals?: { count: number };
  /**
   * This tab is coming BACK to the company (another company was on screen in between): while it queues behind another tab's connection,
   * what it missed was delivered to that tab only, so it refetches once. A cold start does not (the data was loaded a moment ago), and a
   * tab that was away while hidden resyncs through the visibility path. Default false.
   */
  resyncWhenQueued?: boolean;
  /** Delay of the first retry after a refusal (default 60 s, doubling, capped at 5 minutes, jittered). */
  refusalRetryMs?: number;
  onStatus?: (status: SocketStatus) => void;
  /**
   * The live link as THIS tab sees it, also in a tab without the socket (T-483, the live favicon): the leader tells the other tabs over
   * the channel, and a tab that queues behind it asks once. `unknown` until somebody knows.
   */
  onLink?: (link: LinkState) => void;
  /** The server refused the subscription: the owner re-probes the session. */
  onRejected?: () => void;
  /** An error that was survived (a failing lock call, a throwing socket constructor). */
  onError?: (error: unknown) => void;
  random?: () => number;
}

/** live: the socket is open; down: it was lost and is reconnecting; unknown: not connected yet, refused, or no leader. */
export type LinkState = 'live' | 'down' | 'unknown';

/** What a socket status says about the link; `connecting` says nothing new (the state of before stays). */
export function linkOf(status: SocketStatus): LinkState | null {
  if (status === 'open') return 'live';
  if (status === 'waiting') return 'down';
  if (status === 'idle') return 'unknown';
  return null;
}

export const DEFAULT_HIDDEN_GRACE_MS = 60_000;
export const DEFAULT_RESYNC_MIN_MS = 10_000;
export const DEFAULT_RESYNC_JITTER_MS = 3000;
export const DEFAULT_REFUSAL_RETRY_MS = 60_000;
export const MAX_REFUSAL_RETRY_MS = 300_000;

/**
 * Names of the lock and the channel. They carry the sorted list of environments: two tabs that know different lists (one has just
 * learnt of a new environment) must not share a leader whose subscription covers only one of the lists. `v1` is the message
 * version: tabs of an older build ignore each other instead of misreading messages.
 */
export function realtimeName(orgId: string, envIds: readonly string[]): string {
  return `dozor-ws-v1:${orgId}:${[...envIds].sort().join(',')}`;
}

interface Message {
  kind: 'invalidate';
  resources: string[] | 'all';
  envId: string | null;
  slow: boolean;
}

/** The leader's link (`link`), or a tab asking for it (`link?`). Older tabs ignore both (their isMessage wants `invalidate`). */
type LinkMessage = { kind: 'link'; link: LinkState } | { kind: 'link?' };

function isLinkMessage(value: unknown): value is LinkMessage {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false;
  if (value.kind === 'link?') return true;
  return value.kind === 'link' && 'link' in value && (value.link === 'live' || value.link === 'down' || value.link === 'unknown');
}

function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('resources' in value) || !('envId' in value)) return false;
  const { kind, resources, envId } = value;
  // `slow` is optional on the wire: a message without it is an ordinary one
  const slowOk = !('slow' in value) || typeof value.slow === 'boolean';
  return (
    kind === 'invalidate' &&
    (resources === 'all' || (Array.isArray(resources) && resources.every((r) => typeof r === 'string'))) &&
    (envId === null || typeof envId === 'string') &&
    slowOk
  );
}

export interface Realtime {
  stop(): void;
  isLeader(): boolean;
}

export function startRealtime(opts: RealtimeOptions): Realtime {
  const batcher = new InvalidationBatcher(opts.queryClient, opts.orgId, opts.batchWindowMs, opts.slowWindowMs);
  const name = realtimeName(opts.orgId, opts.envIds);
  const channel = opts.createChannel?.(name) ?? null;
  const random = opts.random ?? Math.random;
  const refusals = opts.refusals ?? { count: 0 };
  const grace = opts.hiddenGraceMs ?? DEFAULT_HIDDEN_GRACE_MS;
  const resyncMin = opts.resyncMinMs ?? DEFAULT_RESYNC_MIN_MS;
  let leader = false;
  let stopped = false;
  let socket: SocketClient | null = null;
  let release: (() => void) | null = null;
  let waiting: AbortController | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastResync = Number.NEGATIVE_INFINITY;
  let hiddenSince: number | null = opts.visibility.isHidden() ? Date.now() : null;
  let link: LinkState = 'unknown';
  const setLink = (next: LinkState): void => {
    if (stopped || next === link) return;
    link = next;
    opts.onLink?.(next);
  };
  /** The leader's own link: kept here and told to the other tabs. */
  const leaderLink = (next: LinkState): void => {
    setLink(next);
    channel?.postMessage({ kind: 'link', link: next } satisfies LinkMessage);
  };

  const local = (inv: Invalidation): void => { batcher.add(inv); };
  const shared = (inv: Invalidation): void => {
    local(inv);
    const message: Message = { kind: 'invalidate', resources: inv.resources === 'all' ? 'all' : [...inv.resources], envId: inv.envId, slow: inv.slow === true };
    channel?.postMessage(message);
  };

  /**
   * Refetch everything: at most once per `resyncMin`, and never at the very moment of the (re)connection: a random wait spreads the
   * tabs of all clients out after a deploy. A request while one is pending joins it (nothing is dropped, nothing is doubled).
   */
  const requestResync = (): void => {
    if (resyncTimer !== undefined) return;
    const wait = Math.max(0, lastResync + resyncMin - Date.now()) + random() * (opts.resyncJitterMs ?? DEFAULT_RESYNC_JITTER_MS);
    resyncTimer = setTimeout(() => {
      resyncTimer = undefined;
      lastResync = Date.now();
      if (!stopped) shared({ resources: 'all', envId: null });
    }, wait);
  };

  if (channel) {
    channel.onmessage = (event) => {
      if (isLinkMessage(event.data)) {
        if (event.data.kind === 'link?') {
          if (leader) channel.postMessage({ kind: 'link', link } satisfies LinkMessage);
        } else if (!leader) {
          setLink(event.data.link);
        }
        return;
      }
      if (isMessage(event.data)) {
        local({ resources: event.data.resources === 'all' ? 'all' : new Set(event.data.resources), envId: event.data.envId, slow: event.data.slow === true });
      }
    };
  }

  const report = (error: unknown): void => { opts.onError?.(error); };

  const openSocket = (): void => {
    socket = new SocketClient({
      url: opts.url,
      orgId: opts.orgId,
      envIds: opts.envIds,
      createSocket: opts.createSocket,
      random: opts.random ?? Math.random,
      ...(opts.stableMs === undefined ? {} : { stableMs: opts.stableMs }),
      onStatus: (s) => {
        opts.onStatus?.(s);
        const next = linkOf(s);
        if (next !== null && leader) leaderLink(next);
      },
      onRejected: () => { refused(); },
      // a connection that STAYED open is healthy: the refusals of the past do not count against the next one
      onStable: () => { refusals.count = 0; },
      onError: report,
      onEvent: (event: ServerEvent) => {
        const resources = resourcesForEvent(event.type);
        if (resources.length > 0) shared({ resources: new Set(resources), envId: event.env_id, slow: isHighVolume(event.type) });
      },
      onResync: requestResync,
    });
    socket.start();
  };

  const becomeLeader = (): Promise<void> => {
    leader = true;
    try {
      openSocket();
    } catch (error) {
      // Never stay "leader" without a socket: the next takeover (or this tab, later) must be able to connect.
      report(error);
      leader = false;
      socket = null;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };

  /**
   * The server refused the subscription. The owner looks at the session again, and THIS tab lets go of the lock (another tab, or this
   * one later, may try), then retries slowly with jitter and a growing delay. Staying leader without a socket would leave every tab of
   * the browser without live updates until a reload.
   */
  const refused = (): void => {
    opts.onRejected?.();
    stepDown();
    refusals.count += 1;
    const base = opts.refusalRetryMs ?? DEFAULT_REFUSAL_RETRY_MS;
    const step = Math.min(MAX_REFUSAL_RETRY_MS, base * 2 ** (refusals.count - 1));
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped) return;
      // a hidden tab holds no connection: when it is shown again the visibility path calls acquire() (the retry is already due)
      if (!opts.visibility.isHidden()) acquire();
    }, step * (0.5 + random() / 2));
  };

  const stepDown = (): void => {
    const wasLeader = leader;
    socket?.stop();
    socket = null;
    leader = false;
    // the other tabs hear that nobody holds the link now (the next leader tells them its own)
    if (wasLeader) leaderLink('unknown');
    release?.();
    release = null;
  };

  /** The lock call itself failed: do not leave the tab without live updates, keep an own socket. */
  const ownSocket = (error: unknown): void => {
    report(error);
    if (!stopped && !leader) void becomeLeader();
  };

  const queued = (): void => {
    const controller = new AbortController();
    waiting = controller;
    opts.locks
      ?.request(name, { signal: controller.signal }, async () => {
        waiting = null;
        if (stopped || (opts.visibility.isHidden() && hiddenSince !== null && Date.now() - hiddenSince >= grace)) return;
        await becomeLeader();
      })
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) ownSocket(error);
      })
      .finally(() => {
        if (waiting === controller) waiting = null;
      });
  };

  const acquire = (): void => {
    // while the slow retry after a refusal is counting down, nothing (a tab shown again, a lock released) may connect early
    if (stopped || leader || waiting !== null || retryTimer !== undefined) return;
    if (!opts.locks) {
      void becomeLeader();
      return;
    }
    // Free lock: lead at once. Taken: wait in line for it. (The socket's own open resyncs, so no refetch is needed here.)
    waiting = new AbortController();
    opts.locks
      .request(name, { ifAvailable: true }, async (lock) => {
        waiting = null;
        if (stopped) return;
        if (lock === null) {
          // Behind another tab's connection. Only a tab that is coming back to this company missed anything (see resyncWhenQueued).
          if (opts.resyncWhenQueued === true) local({ resources: 'all', envId: null });
          channel?.postMessage({ kind: 'link?' } satisfies LinkMessage);
          queued();
          return;
        }
        await becomeLeader();
      })
      .catch((error: unknown) => {
        waiting = null;
        ownSocket(error);
      });
  };

  const onVisibility = (): void => {
    if (opts.visibility.isHidden()) {
      hiddenSince = Date.now();
      hiddenTimer = setTimeout(() => {
        hiddenTimer = undefined;
        waiting?.abort();
        waiting = null;
        if (leader || !opts.locks) stepDown();
      }, grace);
      return;
    }
    if (hiddenTimer !== undefined) clearTimeout(hiddenTimer);
    hiddenTimer = undefined;
    const wasHiddenFor = hiddenSince === null ? 0 : Date.now() - hiddenSince;
    hiddenSince = null;
    if (wasHiddenFor >= grace) local({ resources: 'all', envId: null });
    acquire();
  };

  const unsubscribe = opts.visibility.subscribe(onVisibility);
  if (opts.visibility.isHidden()) onVisibility();
  else acquire();

  return {
    isLeader: () => leader,
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      if (hiddenTimer !== undefined) clearTimeout(hiddenTimer);
      if (resyncTimer !== undefined) clearTimeout(resyncTimer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      waiting?.abort();
      stepDown();
      batcher.dispose();
      channel?.close();
    },
  };
}

/** Browser adapters (kept apart from the logic above so that the logic is testable without a browser). */
export function browserVisibility(): VisibilityLike {
  return {
    isHidden: () => document.visibilityState === 'hidden',
    subscribe(listener) {
      document.addEventListener('visibilitychange', listener);
      return () => { document.removeEventListener('visibilitychange', listener); };
    },
  };
}

export function browserLocks(): LockManagerLike | undefined {
  try {
    return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined;
  } catch {
    return undefined;
  }
}

export function browserChannel(): ((name: string) => ChannelLike) | undefined {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  return (name) => {
    const channel = new BroadcastChannel(name);
    const adapter: ChannelLike = {
      onmessage: null,
      postMessage: (message) => { channel.postMessage(message); },
      close: () => { channel.close(); },
    };
    channel.onmessage = (event: MessageEvent<unknown>) => { adapter.onmessage?.({ data: event.data }); };
    return adapter;
  };
}
