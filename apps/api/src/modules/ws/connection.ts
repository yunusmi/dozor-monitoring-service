// One client of /ws: authentication, its messages (rate, size, order), its subscriptions, heartbeat, rechecks and backpressure.
// Nothing it logs names the person, the company or a credential.
import { WsClientMessage, type WsServerEvent } from '@dozor/contracts/ws';
import type { z } from 'zod';
import type { AuthRequest, Logger } from '../../app/index.ts';
import { type AccessChecker, type Caller, CheckCancelled, ChecksQueueFull, type CheckOptions, wayOf } from './access.ts';
import type { PagedTarget } from './paged.ts';
import { mayReceive, pagedCandidate, type Subscription } from './policy.ts';
import { CLOSE, type RealtimeOptions } from './protocol.ts';

/** The part of a `ws` WebSocket used here (the package has no types in this workspace). */
export interface WsClient {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: 'pong' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

const OPEN = 1;

type ClientMessage = z.infer<typeof WsClientMessage>;

/** What a connection needs from the hub: registration (limits per person) and the index of subscriptions by company. */
export interface ConnectionRegistry {
  /** False: too many connections of this person. */
  register(connection: Connection, caller: Caller): boolean;
  subscribed(connection: Connection, orgId: string): void;
  unsubscribed(connection: Connection, orgId: string): void;
  /** Counter of the access changes of a company seen by this process. */
  generation(orgId: string): number;
  closed(connection: Connection): void;
}

export interface ConnectionContext {
  readonly access: AccessChecker;
  readonly registry: ConnectionRegistry;
  readonly options: RealtimeOptions;
  readonly logger: Logger;
  readonly now: () => number;
}

export interface Handshake {
  readonly auth: AuthRequest;
  /** The Origin header, when the client sent one (browsers always do). */
  readonly origin: string | undefined;
  readonly host: string | undefined;
}

type State = 'authenticating' | 'ready' | 'closed';

const LOOPBACK: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a cookie session may be used from this origin (cross-site WebSocket hijacking: a foreign page would ride on the cookie).
 * `same-host`: the whole origin, scheme included, is `https://<Host>`; plain http only on a loopback host (local stand, tests).
 */
export function originAllowed(allowed: RealtimeOptions['allowedOrigins'], origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || origin === 'null') return false;
  if (allowed !== 'same-host') return allowed.includes(origin);
  if (host === undefined) return false;
  let page: URL;
  let expected: URL;
  try {
    page = new URL(origin);
    expected = new URL(`https://${host}`);
  } catch {
    return false;
  }
  // A Host header that is not just host[:port] (a path, user info) matches nothing.
  if (expected.host !== host.toLowerCase()) return false;
  if (page.origin === expected.origin) return true;
  return page.protocol === 'http:' && LOOPBACK.has(page.hostname) && page.host === expected.host;
}

interface Held {
  readonly subscription: Subscription;
  /** What the client asked for: a recheck resolves it again, so a widened scope is picked up and a narrowed one applied. */
  readonly requested: readonly string[];
  /** Incidents the person was paged about, as read for this subscription (T-478, paged.ts); read again after every recheck. */
  readonly paged: Set<string>;
}

/** Incidents remembered as paged per subscription at most; beyond, the pages are asked again (one statement per batch of events). */
export const MAX_PAGED_KNOWN = 1_000;

export class Connection implements PagedTarget {
  #state: State = 'authenticating';
  #caller: Caller | null = null;
  readonly #subscriptions = new Map<string, Held>();
  /** Messages received while the access of an earlier one (or the authentication) is checked. */
  readonly #queue: (ClientMessage | null)[] = [];
  #working = false;
  #windowStart = 0;
  #windowCount = 0;
  #alive = true;
  #recheckPending = false;
  /** A recheck asked for while the authentication ran (a session ended meanwhile): it runs as soon as the connection is ready. */
  #recheckAfterAuth = false;
  /** Computed once from the Origin of the upgrade: whether the cookie session may be used (the same answer for every recheck). */
  readonly #cookieAllowed: boolean;
  /** The checks of this connection give up their place in the queue once it is closed. */
  readonly #checks: CheckOptions = { cancelled: () => this.isClosed };
  #subscribeTimer: ReturnType<typeof setTimeout> | undefined;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #recheckTimer: ReturnType<typeof setInterval> | undefined;
  #slowTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly client: WsClient,
    private readonly handshake: Handshake,
    private readonly context: ConnectionContext,
  ) {
    this.#cookieAllowed = originAllowed(context.options.allowedOrigins, handshake.origin, handshake.host);
  }

  get caller(): Caller | null {
    return this.#caller;
  }

  get isClosed(): boolean {
    return this.#state === 'closed';
  }

  /** Listeners are bound at once (a message may arrive while the authentication runs); the authentication goes on in the background. */
  start(): void {
    this.client.on('message', (data, isBinary) => {
      this.#onMessage(data, isBinary);
    });
    this.client.on('pong', () => {
      this.#alive = true;
    });
    this.client.on('close', () => {
      this.#cleanup();
    });
    // The adapter logs socket errors; a close follows them.
    this.client.on('error', () => undefined);
    this.#armSubscribeTimer();
    void this.#authenticate();
  }

  /**
   * Sends an already serialised event when a subscription of this connection may receive it. True: refused by the environments, but the
   * event is about an incident of a live environment outside the scope of a limited member, so a page may still bring it (T-478): the
   * hub offers it to the paged delivery (paged.ts), which calls deliverPaged.
   */
  deliver(event: WsServerEvent, payload: string): boolean {
    if (this.#state !== 'ready' || this.client.readyState !== OPEN) return false;
    const held = this.#subscriptions.get(event.org_id.toLowerCase());
    if (held === undefined) return false;
    if (!mayReceive(held.subscription, event)) return pagedCandidate(held.subscription, event) !== null;
    this.#send(payload);
    return false;
  }

  get pagedUserId(): string | null {
    return this.#state === 'ready' ? (this.#caller?.userId ?? null) : null;
  }

  knowsPaged(orgId: string, incidentId: string): boolean {
    return this.#subscriptions.get(orgId.toLowerCase())?.paged.has(incidentId.toLowerCase()) ?? false;
  }

  /** The page of the person was found (paged.ts): sent when the subscription held now still admits the event through a page. */
  deliverPaged(event: WsServerEvent, payload: string): void {
    if (this.#state !== 'ready' || this.client.readyState !== OPEN) return;
    const held = this.#subscriptions.get(event.org_id.toLowerCase());
    if (held === undefined) return;
    const incidentId = pagedCandidate(held.subscription, event);
    if (incidentId === null) return;
    if (held.paged.size < MAX_PAGED_KNOWN) held.paged.add(incidentId);
    this.#send(payload);
  }

  #send(payload: string): void {
    // A reader that does not keep up gets no partial stream: it is closed, reconnects and refetches what it shows (socket.ts onResync).
    if (this.client.bufferedAmount > this.context.options.highWaterBytes) {
      this.#slow();
      return;
    }
    this.client.send(payload);
  }

  /** Checks the session and every subscription again (after `accessChanged`, and on the timer). */
  recheck(): void {
    if (this.#state === 'authenticating') {
      this.#recheckAfterAuth = true;
      return;
    }
    if (this.#state !== 'ready' || this.#recheckPending) return;
    this.#recheckPending = true;
    this.#enqueue(null);
  }

  close(code: number): void {
    if (this.isClosed) return;
    this.#cleanup();
    if (this.client.readyState === OPEN) this.client.close(code);
  }

  // ---- authentication ----------------------------------------------------------------------------------------------------------------

  async #authenticate(): Promise<void> {
    let caller: Caller | null;
    try {
      // A cookie from a foreign origin is not even looked at: the answer is the one for no credential (no signed-in oracle).
      // Counted in the log without any field (no origin, no person), to see attempts and misconfigured origins.
      if (!this.#cookieAllowed && this.handshake.auth.headers.cookie !== undefined && wayOf(this.handshake.auth, false) === null) {
        this.context.logger.warn('ws.cookie_origin_refused');
      }
      caller = await this.context.access.authenticate(this.handshake.auth, this.#cookieAllowed, this.#checks);
    } catch (error) {
      this.#fail(error);
      return;
    }
    if (this.isClosed) return;
    if (caller === null) {
      this.close(CLOSE.unauthenticated);
      return;
    }
    if (!this.context.registry.register(this, caller)) {
      this.close(CLOSE.tryLater);
      return;
    }
    this.#caller = caller;
    this.#state = 'ready';
    this.#startTimers();
    if (this.#recheckAfterAuth) this.recheck();
    this.#pump();
  }

  // ---- messages ----------------------------------------------------------------------------------------------------------------------

  #onMessage(data: unknown, isBinary: boolean): void {
    if (this.isClosed) return;
    const now = this.context.now();
    const { limit, windowMs } = this.context.options.messageLimit;
    if (now - this.#windowStart >= windowMs) {
      this.#windowStart = now;
      this.#windowCount = 0;
    }
    this.#windowCount += 1;
    if (this.#windowCount > limit) {
      this.close(CLOSE.policy);
      return;
    }
    const message = isBinary ? null : parseClientMessage(data);
    if (message === null) {
      this.close(CLOSE.policy);
      return;
    }
    // The client did subscribe: time spent waiting for an access check (ConcurrencyLimit) must not end in 4408.
    if (message.type === 'subscribe') this.#clearSubscribeTimer();
    this.#enqueue(message);
  }

  /** `null` in the queue is a recheck: it runs in order with the messages, never in parallel with a subscribe of the same company. */
  #enqueue(item: ClientMessage | null): void {
    if (item !== null && this.#queue.filter((m) => m !== null).length >= this.context.options.maxQueuedMessages) {
      this.close(CLOSE.policy);
      return;
    }
    this.#queue.push(item);
    this.#pump();
  }

  #pump(): void {
    if (this.#working || this.#state !== 'ready') return;
    const next = this.#queue.shift();
    if (next === undefined) return;
    this.#working = true;
    const step = next === null ? this.#recheckNow() : next.type === 'subscribe' ? this.#subscribe(next.org_id, next.env_ids) : this.#unsubscribe(next.org_id);
    step.then(
      () => {
        this.#working = false;
        this.#pump();
      },
      (error: unknown) => {
        this.#working = false;
        this.#fail(error);
      },
    );
  }

  async #subscribe(orgId: string, envIds: readonly string[]): Promise<void> {
    const caller = this.#caller;
    if (caller === null) return;
    const org = orgId.toLowerCase();
    if (!this.#subscriptions.has(org) && this.#subscriptions.size >= this.context.options.maxOrgsPerConnection) {
      this.close(CLOSE.policy);
      return;
    }
    // An access change of the company while the read runs may have missed this connection (not in the index yet): checked below.
    const generation = this.context.registry.generation(org);
    const subscription = await this.context.access.subscription(caller, org, envIds, this.#checks);
    if (this.isClosed) return;
    if (subscription === null) {
      // Not a member, or no such company: the same answer for both.
      this.close(CLOSE.forbidden);
      return;
    }
    this.#subscriptions.set(org, { subscription, requested: [...envIds], paged: new Set() });
    this.context.registry.subscribed(this, org);
    this.#clearSubscribeTimer();
    if (this.context.registry.generation(org) !== generation) this.recheck();
  }

  #unsubscribe(orgId: string): Promise<void> {
    const org = orgId.toLowerCase();
    if (this.#subscriptions.delete(org)) {
      this.context.registry.unsubscribed(this, org);
      if (this.#subscriptions.size === 0) this.#armSubscribeTimer();
    }
    return Promise.resolve();
  }

  async #recheckNow(): Promise<void> {
    this.#recheckPending = false;
    const caller = this.#caller;
    if (caller === null) return;
    const again = await this.context.access.authenticate(this.handshake.auth, this.#cookieAllowed, this.#checks);
    if (this.isClosed) return;
    if (again === null || again.userId !== caller.userId) {
      this.close(CLOSE.unauthenticated);
      return;
    }
    // The caller as authenticated now (T-382: a second factor switched off since is seen by the subscriptions below).
    this.#caller = again;
    for (const [org, held] of [...this.#subscriptions]) {
      const subscription = await this.context.access.subscription(again, org, held.requested, this.#checks);
      if (this.isClosed) return;
      if (subscription === null) {
        this.close(CLOSE.forbidden);
        return;
      }
      // An unsubscribe that ran meanwhile is not undone: the queue is sequential, so it cannot have, but the map is the truth.
      if (this.#subscriptions.has(org)) this.#subscriptions.set(org, { subscription, requested: held.requested, paged: new Set() });
    }
  }

  // ---- timers, slow readers, the end -------------------------------------------------------------------------------------------------

  #startTimers(): void {
    const { pingIntervalMs, recheckIntervalMs } = this.context.options;
    this.#pingTimer = setInterval(() => {
      if (!this.#alive) {
        // No answer to the previous ping: the client is gone or hangs; no close handshake with it.
        this.#cleanup();
        this.client.terminate();
        return;
      }
      this.#alive = false;
      if (this.client.readyState === OPEN) this.client.ping();
    }, pingIntervalMs);
    this.#pingTimer.unref();
    // Spread out: connections opened together (after a deploy) do not all hit the database in the same second.
    const jitter = Math.floor(recheckIntervalMs * (0.75 + Math.random() / 2));
    this.#recheckTimer = setInterval(() => {
      this.recheck();
    }, jitter);
    this.#recheckTimer.unref();
  }

  #armSubscribeTimer(): void {
    this.#clearSubscribeTimer();
    this.#subscribeTimer = setTimeout(() => {
      this.close(CLOSE.subscribeTimeout);
    }, this.context.options.subscribeTimeoutMs);
    this.#subscribeTimer.unref();
  }

  #clearSubscribeTimer(): void {
    if (this.#subscribeTimer !== undefined) clearTimeout(this.#subscribeTimer);
    this.#subscribeTimer = undefined;
  }

  #slow(): void {
    if (this.#slowTimer !== undefined) return;
    this.context.logger.warn('ws.slow_reader', { bufferedBytes: this.client.bufferedAmount });
    const client = this.client;
    this.close(CLOSE.tryLater);
    // The close frame waits behind the queued data; a reader that never drains it is cut off.
    this.#slowTimer = setTimeout(() => {
      client.terminate();
    }, this.context.options.slowCloseGraceMs);
    this.#slowTimer.unref();
  }

  #fail(error: unknown): void {
    // Closed while the check waited: nothing ran, nothing to report.
    if (error instanceof CheckCancelled) return;
    if (error instanceof ChecksQueueFull) {
      this.context.logger.warn('ws.checks_queue_full');
      this.close(CLOSE.tryLater);
      return;
    }
    this.context.logger.error('ws.access_check_failed', error);
    this.close(CLOSE.internal);
  }

  #cleanup(): void {
    if (this.isClosed) return;
    this.#state = 'closed';
    this.#queue.length = 0;
    this.#clearSubscribeTimer();
    if (this.#pingTimer !== undefined) clearInterval(this.#pingTimer);
    if (this.#recheckTimer !== undefined) clearInterval(this.#recheckTimer);
    this.#subscriptions.clear();
    this.context.registry.closed(this);
  }
}

/** A text frame with exactly one client message of contracts/ws, or null. */
export function parseClientMessage(data: unknown): ClientMessage | null {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (Buffer.isBuffer(data)) text = data.toString('utf8');
  else return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = WsClientMessage.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
