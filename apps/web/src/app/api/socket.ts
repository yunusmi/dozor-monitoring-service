import { parseServerEvent, toServerEvent, type ServerEvent } from './contracts';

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

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1000, maxMs: 30_000, factor: 2 };

/** "Equal jitter": half of the exponential delay is fixed, half is random, so that many tabs do not reconnect in the same instant. */
export function backoffDelay(attempt: number, backoff: BackoffOptions, random: () => number): number {
  const exp = Math.min(backoff.maxMs, backoff.baseMs * backoff.factor ** Math.max(0, attempt));
  const raw = random();
  // NaN would make the timer fire at once: an unusable random value gives the longest (safest) delay of the step
  const r = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
  return Math.round(exp / 2 + (exp / 2) * r);
}

/** Close codes after which reconnecting cannot help: the session is gone (policy violation / app-defined 4401, 4403). */
const AUTH_CLOSE_CODES: ReadonlySet<number> = new Set([1008, 4401, 4403]);

export interface SocketClientOptions {
  url: string;
  orgId: string;
  envIds: readonly string[];
  createSocket: (url: string) => SocketLike;
  onEvent: (event: ServerEvent) => void;
  /** The connection came back after a loss: events in the gap are lost, so everything is refetched. Not called for a clean first open. */
  onResync: () => void;
  onStatus?: (status: SocketStatus) => void;
  onUnauthenticated?: () => void;
  backoff?: BackoffOptions;
  random?: () => number;
}

/** Reconnecting subscription to `org + environments`. Messages of the wrong org or env, unknown and malformed events are dropped. */
export class SocketClient {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private everOpened = false;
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

  private setStatus(status: SocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.opts.onStatus?.(status);
  }

  private connect(): void {
    this.setStatus('connecting');
    const socket = this.opts.createSocket(this.opts.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      socket.send(JSON.stringify({ type: 'subscribe', org_id: this.opts.orgId, env_ids: [...this.envIds] }));
      // Events of the gap are lost: after a reconnect, and also when the very first open needed several attempts.
      const missedSomething = this.everOpened || this.attempt > 0;
      this.attempt = 0;
      this.setStatus('open');
      if (missedSomething) this.opts.onResync();
      this.everOpened = true;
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
      if (AUTH_CLOSE_CODES.has(event.code)) {
        this.stopped = true;
        this.setStatus('idle');
        this.opts.onUnauthenticated?.();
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
    const event = toServerEvent(parsed.event);
    if (event === null) {
      this.ignored += 1;
      return;
    }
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
