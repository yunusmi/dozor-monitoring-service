// The connections of this process, indexed by company, and the delivery of bus messages to them. An event is serialised once and
// offered only to the connections subscribed to its company; each connection applies the environment rule itself (policy.ts).
import type { BusMessage, RealtimeBus } from './bus.ts';
import { Connection, type ConnectionContext, type ConnectionRegistry, type Handshake, type WsClient } from './connection.ts';
import type { Caller } from './access.ts';
import { CLOSE } from './protocol.ts';
import type { RateLimiter } from '../../app/rate-limit.ts';

export class RealtimeHub implements ConnectionRegistry {
  readonly #all = new Set<Connection>();
  readonly #byOrg = new Map<string, Set<Connection>>();
  readonly #perUser = new Map<string, number>();
  readonly #userOf = new Map<Connection, string>();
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
    connection.start();
    return connection;
  }

  register(connection: Connection, caller: Caller): boolean {
    if (connection.isClosed || !this.#all.has(connection)) return false;
    const count = this.#perUser.get(caller.userId) ?? 0;
    if (count >= this.context.options.maxConnectionsPerUser) return false;
    // A connection counts as a request of its caller (the limit of the foundation, shared with HTTP).
    const limiter = this.context.callerLimiter;
    if (limiter !== undefined && limiter.hit(`user:${caller.userId}`, this.context.now()) !== null) return false;
    this.#perUser.set(caller.userId, count + 1);
    this.#userOf.set(connection, caller.userId);
    return true;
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
    for (const orgId of [...(this.#orgsOf.get(connection) ?? [])]) this.unsubscribed(connection, orgId);
    this.#orgsOf.delete(connection);
    const userId = this.#userOf.get(connection);
    if (userId !== undefined) {
      this.#userOf.delete(connection);
      const left = (this.#perUser.get(userId) ?? 1) - 1;
      if (left > 0) this.#perUser.set(userId, left);
      else this.#perUser.delete(userId);
    }
  }

  dispatch(message: BusMessage): void {
    if (message.kind === 'access') {
      for (const connection of [...(this.#byOrg.get(message.orgId) ?? [])]) {
        if (message.userId === null || connection.caller?.userId === message.userId) connection.recheck();
      }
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

  /** Subscribed companies (tests and diagnostics). */
  get companies(): number {
    return this.#byOrg.size;
  }

  stop(): void {
    this.#unsubscribeBus?.();
    this.#unsubscribeBus = null;
    for (const connection of [...this.#all]) connection.close(CLOSE.goingAway);
  }
}

