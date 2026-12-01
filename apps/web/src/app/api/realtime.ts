// Live updates: ONE WebSocket per browser, however many tabs of the panel are open.
//
// Choice (documented because it is a trade-off): the tab that holds the Web Lock `dozor-ws:<org>` is the LEADER. Only the leader
// opens the socket; it forwards "what became stale" over a BroadcastChannel and the other tabs invalidate their own query caches.
// Why not a socket per tab: N tabs = N subscriptions and N times the server load for the same events, and every tab would
// refetch the same data. Why not SharedWorker: not available on Android Chrome / some mobile browsers.
// A hidden tab keeps the socket for `hiddenGraceMs`, then steps down (closes the socket, releases the lock) so that a background
// tab does not hold a connection; another visible tab takes over. When a tab becomes visible again after the grace period, or a
// new leader connects, everything is refetched, because events in the gap are lost.
// Without Web Locks (old browsers) every tab keeps its own socket: correct, only less efficient.
import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from './contracts';
import { InvalidationBatcher, resourcesForEvent, type Invalidation } from './invalidation';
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
  envIds: readonly string[];
  url: string;
  createSocket: (url: string) => SocketLike;
  locks?: LockManagerLike | undefined;
  createChannel?: ((name: string) => ChannelLike) | undefined;
  visibility: VisibilityLike;
  hiddenGraceMs?: number;
  batchWindowMs?: number;
  onStatus?: (status: SocketStatus) => void;
  onUnauthenticated?: () => void;
  random?: () => number;
}

export const DEFAULT_HIDDEN_GRACE_MS = 60_000;

type Message = { kind: 'invalidate'; resources: string[] | 'all'; envId: string | null };

function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('resources' in value) || !('envId' in value)) return false;
  const { kind, resources, envId } = value;
  return (
    kind === 'invalidate' &&
    (resources === 'all' || (Array.isArray(resources) && resources.every((r) => typeof r === 'string'))) &&
    (envId === null || typeof envId === 'string')
  );
}

export interface Realtime {
  stop(): void;
  isLeader(): boolean;
}

export function startRealtime(opts: RealtimeOptions): Realtime {
  const batcher = new InvalidationBatcher(opts.queryClient, opts.orgId, opts.batchWindowMs);
  const channel = opts.createChannel?.(`dozor-ws:${opts.orgId}`) ?? null;
  const grace = opts.hiddenGraceMs ?? DEFAULT_HIDDEN_GRACE_MS;
  let leader = false;
  let everLed = false;
  let stopped = false;
  let socket: SocketClient | null = null;
  let release: (() => void) | null = null;
  let waiting: AbortController | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  let hiddenSince: number | null = opts.visibility.isHidden() ? Date.now() : null;

  const local = (inv: Invalidation): void => { batcher.add(inv); };
  const shared = (inv: Invalidation): void => {
    local(inv);
    const message: Message = { kind: 'invalidate', resources: inv.resources === 'all' ? 'all' : [...inv.resources], envId: inv.envId };
    channel?.postMessage(message);
  };

  if (channel) {
    channel.onmessage = (event) => {
      if (isMessage(event.data)) local({ resources: event.data.resources === 'all' ? 'all' : new Set(event.data.resources), envId: event.data.envId });
    };
  }

  const openSocket = (): void => {
    socket = new SocketClient({
      url: opts.url,
      orgId: opts.orgId,
      envIds: opts.envIds,
      createSocket: opts.createSocket,
      random: opts.random ?? Math.random,
      onStatus: (s) => opts.onStatus?.(s),
      onUnauthenticated: () => opts.onUnauthenticated?.(),
      onEvent: (event: ServerEvent) => {
        const resources = resourcesForEvent(event.type);
        if (resources.length > 0) shared({ resources: new Set(resources), envId: event.env_id });
      },
      onResync: () => { shared({ resources: 'all', envId: null }); },
    });
    socket.start();
  };

  const becomeLeader = (resync: boolean): Promise<void> => {
    leader = true;
    // Events between the previous leader's last message and now are unknown: refetch once. Not at a cold start with a free lock.
    if (resync) shared({ resources: 'all', envId: null });
    openSocket();
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };

  const stepDown = (): void => {
    socket?.stop();
    socket = null;
    leader = false;
    release?.();
    release = null;
  };

  const queued = (): void => {
    const controller = new AbortController();
    waiting = controller;
    const name = `dozor-ws:${opts.orgId}`;
    opts.locks
      ?.request(name, { signal: controller.signal }, async () => {
        waiting = null;
        if (stopped || (opts.visibility.isHidden() && hiddenSince !== null && Date.now() - hiddenSince >= grace)) return;
        everLed = true;
        // Another tab led until now: what it received after our last data is unknown.
        await becomeLeader(true);
      })
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
      })
      .finally(() => {
        if (waiting === controller) waiting = null;
      });
  };

  const acquire = (): void => {
    if (stopped || leader || waiting !== null) return;
    if (!opts.locks) {
      void becomeLeader(everLed);
      everLed = true;
      return;
    }
    // Free lock: lead at once (no refetch at a cold start). Taken: wait in line for it.
    waiting = new AbortController();
    opts.locks
      .request(`dozor-ws:${opts.orgId}`, { ifAvailable: true }, async (lock) => {
        waiting = null;
        if (lock === null) {
          queued();
          return;
        }
        if (stopped) return;
        const resync = everLed;
        everLed = true;
        await becomeLeader(resync);
      })
      .catch((error: unknown) => {
        waiting = null;
        throw error;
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
  return typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined;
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
