import { parseServerEvent, type ServerEvent } from './contracts';

/** What the client needs from a WebSocket; the browser's WebSocket fits. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export type SocketStatus = 'idle' | 'connecting' | 'open' | 'waiting';

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  factor: number;
}

/**
 * The first delay is wide (0-10 s), not 0.5-1 s: after a deploy or a gateway restart every client of the company is disconnected at
 * the same moment, and a narrow first window sends all of them back at once (and each tab then refetches everything).
 */
export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 10_000, maxMs: 60_000, factor: 2 };
/** Never reconnect in the same instant: a random value of 0 must not mean "at once". */
export const MIN_RECONNECT_MS = 250;

/** "Full jitter": anywhere between the minimum and the exponential step, so that many clients spread out instead of arriving together. */
export function backoffDelay(attempt: number, backoff: BackoffOptions, random: () => number): number {
  const exp = Math.min(backoff.maxMs, backoff.baseMs * backoff.factor ** Math.max(0, attempt));
  const raw = random();
  // NaN would make the timer fire at once: an unusable random value gives the longest (safest) delay of the step
  const r = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
  return Math.max(MIN_RECONNECT_MS, Math.round(exp * r));
}

/**
 * Close codes after which reconnecting cannot help until the access is looked at again: 1008 policy violation, and the app codes
 * 4401/4403 (not in the contracts or API.md yet: open question Q-46). They do NOT mean "the session is gone": the account may merely
 * have lost this company or environment. The owner of the client re-probes the session (`onRejected`), it does not sign out.
 */
const REJECT_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4401, 4403]);

/** An open connection counts as healthy (the backoff starts over) only after this long: a server that accepts and then closes must not be hammered. */
export const STABLE_OPEN_MS = 20_000;

export interface SocketClientOptions {
  url: string;
  orgId: string;
  envIds: readonly string[];
  createSocket: (url: string) => SocketLike;
  onEvent: (event: ServerEvent) => void;
  /** The connection is open and subscribed: events between the last data load (or the last connection) and now are unknown, so refetch. EVERY open calls it. */
  onResync: () => void;
  onStatus?: (status: SocketStatus) => void;
  /** The connection has been open for `stableMs`: it is healthy. */
  onStable?: () => void;
  /** The server refused this client (close code 1008/4401/4403): the socket stays stopped; the caller re-probes the session. */
  onRejected?: () => void;
  /** An error the client survived (createSocket threw): reported, then the reconnect goes on. */
  onError?: (error: unknown) => void;
  backoff?: BackoffOptions;
  stableMs?: number;
  random?: () => number;
}

/** Reconnecting subscription to `org + environments`. Messages of the wrong org or env, unknown and malformed events are dropped. */
export class SocketClient {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private status: SocketStatus = 'idle';
  private readonly envIds: ReadonlySet<string>;
  /** Unknown or malformed events seen (visible to tests and diagnostics, never an error to the user). */
  ignored = 0;

  constructor(private readonly opts: SocketClientOptions) {
    this.envIds = new Set(opts.envIds);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearStable();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close(1000);
    }
    this.setStatus('idle');
  }

  getStatus(): SocketStatus {
    return this.status;
  }

  private clearStable(): void {
    if (this.stableTimer !== undefined) clearTimeout(this.stableTimer);
    this.stableTimer = undefined;
  }

  private setStatus(status: SocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.opts.onStatus?.(status);
  }

  private connect(): void {
    this.setStatus('connecting');
    let socket: SocketLike;
    try {
      socket = this.opts.createSocket(this.opts.url);
    } catch (error) {
      // A throwing constructor (blocked by the browser, a malformed URL) must not end the reconnecting for good.
      this.opts.onError?.(error);
      this.schedule();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      socket.send(JSON.stringify({ type: 'subscribe', org_id: this.opts.orgId, env_ids: [...this.envIds] }));
      this.setStatus('open');
      // The backoff starts over only for a connection that STAYS open; one the server closes at once keeps growing the delay.
      this.clearStable();
      this.stableTimer = setTimeout(() => {
        this.stableTimer = undefined;
        this.attempt = 0;
        this.opts.onStable?.();
      }, this.opts.stableMs ?? STABLE_OPEN_MS);
      // Anything that happened between the last data load (or the last connection) and this open is unknown: every open resyncs.
      this.opts.onResync();
    };
    socket.onmessage = (message) => {
      if (this.socket === socket) this.handle(message.data);
    };
    socket.onerror = () => {
      // the close event follows and drives the reconnect
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearStable();
      if (REJECT_CLOSE_CODES.has(event.code)) {
        this.stopped = true;
        this.setStatus('idle');
        this.opts.onRejected?.();
        return;
      }
      this.schedule();
    };
  }

  private schedule(): void {
    if (this.stopped) return;
    this.setStatus('waiting');
    const delay = backoffDelay(this.attempt, this.opts.backoff ?? DEFAULT_BACKOFF, this.opts.random ?? Math.random);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private handle(data: unknown): void {
    if (typeof data !== 'string') {
      this.ignored += 1;
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      this.ignored += 1;
      return;
    }
    const parsed = parseServerEvent(raw);
    if (!parsed.ok) {
      this.ignored += 1;
      return;
    }
    const event = parsed.event;
    if (event.org_id !== this.opts.orgId) return;
    if (event.env_id !== null && !this.envIds.has(event.env_id)) return;
    this.opts.onEvent(event);
  }
}

/** The browser's WebSocket as a SocketLike (the event handlers of the DOM type take an Event argument). */
export function browserSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  const adapter: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => { ws.send(data); },
    close: (code) => { ws.close(code); },
  };
  ws.onopen = () => { adapter.onopen?.(); };
  ws.onmessage = (event: MessageEvent<unknown>) => { adapter.onmessage?.({ data: event.data }); };
  ws.onclose = (event) => { adapter.onclose?.({ code: event.code }); };
  ws.onerror = () => { adapter.onerror?.(); };
  return adapter;
}
