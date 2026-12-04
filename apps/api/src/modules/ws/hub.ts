// The connections of this process, indexed by company, and the delivery of bus messages to them. An event is serialised once and
// offered only to the connections subscribed to its company; each connection applies the environment rule itself (policy.ts).
// Access messages: `session` rechecks every connection of the person at once (also unsubscribed ones and those still signing in);
// `access` of one person likewise; a company-wide `access` rechecks the company's connections spread over a random delay, and the
// access checks themselves are limited in flight (access.ts), so a big company does not hit the database all at once.
import type { BusMessage, RealtimeBus } from './bus.ts';
import { Connection, type ConnectionContext, type ConnectionRegistry, type Handshake, type WsClient } from './connection.ts';
import type { Caller } from './access.ts';
import { CLOSE } from './protocol.ts';
import type { RateLimiter } from '../../app/rate-limit.ts';

export class RealtimeHub implements ConnectionRegistry {
  readonly #all = new Set<Connection>();
  readonly #byOrg = new Map<string, Set<Connection>>();
  /** Signed-in connections of each person, subscribed or not. */
  readonly #byUser = new Map<string, Set<Connection>>();
  readonly #userOf = new Map<Connection, string>();
  /** Accepted, still signing in: a session that ends meanwhile is checked again once they are ready. */
  readonly #pending = new Set<Connection>();
  /** Access changes seen per company (connection.ts compares it around the read of a subscription). */
  readonly #generations = new Map<string, number>();
  readonly #spreadTimers = new Set<ReturnType<typeof setTimeout>>();
  /** The companies of each connection, so that a close does not scan every company. */
  readonly #orgsOf = new Map<Connection, Set<string>>();
  #unsubscribeBus: (() => void) | null = null;

  constructor(
    private readonly context: Omit<ConnectionContext, 'registry'> & { readonly callerLimiter?: RateLimiter },
    bus: RealtimeBus,
  ) {
    this.#unsubscribeBus = bus.subscribe((message) => {
      this.dispatch(message);
    });
  }

  get size(): number {
    return this.#all.size;
  }

  /** A new client of the gateway. Above the limit of the process it is closed at once (1013, the client retries later). */
  accept(client: WsClient, handshake: Handshake): Connection | null {
    if (this.#all.size >= this.context.options.maxConnections) {
      client.close(CLOSE.tryLater);
      return null;
    }
    const connection = new Connection(client, handshake, { ...this.context, registry: this });
    this.#all.add(connection);
    this.#pending.add(connection);
    connection.start();
    return connection;
  }

  register(connection: Connection, caller: Caller): boolean {
    if (connection.isClosed || !this.#all.has(connection)) return false;
    const mine = this.#byUser.get(caller.userId);
    if ((mine?.size ?? 0) >= this.context.options.maxConnectionsPerUser) return false;
    // A connection counts as a request of its caller (the limit of the foundation, shared with HTTP).
    const limiter = this.context.callerLimiter;
    if (limiter !== undefined && limiter.hit(`user:${caller.userId}`, this.context.now()) !== null) return false;
    if (mine === undefined) this.#byUser.set(caller.userId, new Set([connection]));
    else mine.add(connection);
    this.#userOf.set(connection, caller.userId);
    this.#pending.delete(connection);
    return true;
  }

  generation(orgId: string): number {
    return this.#generations.get(orgId) ?? 0;
  }

  subscribed(connection: Connection, orgId: string): void {
    let set = this.#byOrg.get(orgId);
    if (set === undefined) {
      set = new Set();
      this.#byOrg.set(orgId, set);
    }
    set.add(connection);
    let orgs = this.#orgsOf.get(connection);
    if (orgs === undefined) {
      orgs = new Set();
      this.#orgsOf.set(connection, orgs);
    }
    orgs.add(orgId);
  }

  unsubscribed(connection: Connection, orgId: string): void {
    this.#orgsOf.get(connection)?.delete(orgId);
    const set = this.#byOrg.get(orgId);
    if (set === undefined) return;
    set.delete(connection);
    if (set.size === 0) this.#byOrg.delete(orgId);
  }

  closed(connection: Connection): void {
    if (!this.#all.delete(connection)) return;
    this.#pending.delete(connection);
    for (const orgId of [...(this.#orgsOf.get(connection) ?? [])]) this.unsubscribed(connection, orgId);
    this.#orgsOf.delete(connection);
    const userId = this.#userOf.get(connection);
    if (userId !== undefined) {
      this.#userOf.delete(connection);
      const mine = this.#byUser.get(userId);
      mine?.delete(connection);
      if (mine?.size === 0) this.#byUser.delete(userId);
    }
  }

  dispatch(message: BusMessage): void {
    if (message.kind === 'session') {
      for (const connection of [...(this.#byUser.get(message.userId) ?? []), ...this.#pending]) connection.recheck();
      return;
    }
    if (message.kind === 'access') {
      this.#generations.set(message.orgId, this.generation(message.orgId) + 1);
      if (message.userId !== null) {
        for (const connection of [...(this.#byUser.get(message.userId) ?? [])]) connection.recheck();
        return;
      }
      for (const connection of [...(this.#byOrg.get(message.orgId) ?? [])]) this.#spread(connection);
      return;
    }
    const { event } = message;
    const set = this.#byOrg.get(event.org_id.toLowerCase());
    if (set === undefined || set.size === 0) return;
    const payload = JSON.stringify(event);
    for (const connection of [...set]) {
      try {
        connection.deliver(event, payload);
      } catch (error) {
        // A socket that fails on send is closed by ws itself; one bad client never stops the others.
        this.context.logger.error('ws.deliver_failed', error);
      }
    }
  }

  /** A recheck after a random delay of 0..broadcastSpreadMs (at once when it is 0). */
  #spread(connection: Connection): void {
    const spread = this.context.options.broadcastSpreadMs;
    if (spread <= 0) {
      connection.recheck();
      return;
    }
    const timer = setTimeout(() => {
      this.#spreadTimers.delete(timer);
      connection.recheck();
    }, Math.floor(Math.random() * spread));
    timer.unref();
    this.#spreadTimers.add(timer);
  }

  /** Subscribed companies (tests and diagnostics). */
  get companies(): number {
    return this.#byOrg.size;
  }

  stop(): void {
    this.#unsubscribeBus?.();
    this.#unsubscribeBus = null;
    for (const timer of this.#spreadTimers) clearTimeout(timer);
    this.#spreadTimers.clear();
    for (const connection of [...this.#all]) connection.close(CLOSE.goingAway);
  }
}

