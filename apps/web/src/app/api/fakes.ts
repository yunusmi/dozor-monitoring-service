import type { ChannelLike, LockManagerLike, VisibilityLike } from './realtime';
import type { SocketLike } from './socket';

export const ORG = '3f2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f';
export const ENV = '4a2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f';
export const OTHER_ENV = '5a2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f';
export const SERVICE = '6a2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f';

export class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closedWith: number | undefined;
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(data); }
  close(code?: number): void { this.closedWith = code; }
  open(): void { this.onopen?.(); }
  receive(message: unknown): void { this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) }); }
  drop(code = 1006): void { this.onclose?.({ code }); }
}

export function serviceState(overrides: { org_id?: string; env_id?: string | null } = {}): unknown {
  return {
    type: 'service.state',
    org_id: ORG,
    env_id: ENV,
    at: '2026-12-01T10:00:00.000Z',
    data: { service_id: SERVICE, state: 'critical' },
    ...overrides,
  };
}


/** Web Locks in miniature: one holder per name, a FIFO queue, abortable waiting. */
export class FakeLocks implements LockManagerLike {
  private readonly held = new Set<string>();
  private readonly queue = new Map<string, Array<{ run: (lock: unknown) => Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }>>();

  request(name: string, options: { readonly signal: AbortSignal } | { readonly ifAvailable: true }, callback: (lock: unknown) => Promise<unknown>): Promise<unknown> {
    if ('ifAvailable' in options) {
      if (this.held.has(name)) return callback(null);
      return this.grant(name, callback);
    }
    return new Promise((resolve, reject) => {
      const entry = { run: callback, resolve, reject };
      const list = this.queue.get(name) ?? [];
      list.push(entry);
      this.queue.set(name, list);
      options.signal.addEventListener('abort', () => {
        const idx = list.indexOf(entry);
        if (idx >= 0) {
          list.splice(idx, 1);
          reject(new DOMException('aborted', 'AbortError'));
        }
      });
      this.pump(name);
    });
  }

  private grant(name: string, run: (lock: unknown) => Promise<unknown>): Promise<unknown> {
    this.held.add(name);
    return run({ name }).finally(() => {
      this.held.delete(name);
      this.pump(name);
    });
  }

  private pump(name: string): void {
    if (this.held.has(name)) return;
    const next = this.queue.get(name)?.shift();
    if (next === undefined) return;
    this.grant(name, next.run).then(next.resolve, next.reject);
  }
}

/** BroadcastChannel in miniature: a message reaches every OTHER channel of the same name. */
export class FakeChannelHub {
  private readonly channels = new Map<string, Set<FakeChannel>>();
  create = (name: string): ChannelLike => {
    const channel = new FakeChannel(name, this);
    const set = this.channels.get(name) ?? new Set();
    set.add(channel);
    this.channels.set(name, set);
    return channel;
  };
  deliver(from: FakeChannel, name: string, message: unknown): void {
    for (const c of this.channels.get(name) ?? []) if (c !== from && !c.closed) c.onmessage?.({ data: message });
  }
}

export class FakeChannel implements ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(private readonly name: string, private readonly hub: FakeChannelHub) {}
  postMessage(message: unknown): void { this.hub.deliver(this, this.name, message); }
  close(): void { this.closed = true; }
}

export class FakeVisibility implements VisibilityLike {
  hidden = false;
  private readonly listeners = new Set<() => void>();
  isHidden(): boolean { return this.hidden; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  set(hidden: boolean): void {
    this.hidden = hidden;
    for (const l of [...this.listeners]) l();
  }
}
