// The bus between the producers of events and the gateways. In one process: the in-process bus. With several API instances and the
// worker, RabbitMQ carries the messages between processes (README.md, "Feeding from the worker and several API instances"): every
// instance consumes every message and its gateway delivers it to its own connections. Only committed facts ever enter the bus.
import type { WsServerEvent } from '@dozor/contracts/ws';

export type BusMessage =
  /** An event, already validated by its contract (publisher.ts). */
  | { readonly kind: 'event'; readonly event: WsServerEvent }
  /** The access of a member (or, with `userId: null`, of everybody in the company) changed: connections check it again. */
  | { readonly kind: 'access'; readonly orgId: string; readonly userId: string | null }
  /** A session or a token of the person ended (logout, revoke, password change): every connection of the person checks again. */
  | { readonly kind: 'session'; readonly userId: string };

export type BusListener = (message: BusMessage) => void;

export interface RealtimeBus {
  publish(message: BusMessage): void;
  /** Returns the unsubscribe function. */
  subscribe(listener: BusListener): () => void;
}

/** Sends a message committed in this process to the other API instances (relay.ts). Never throws, never blocks. */
export interface BusOutbound {
  send(message: BusMessage): void;
}

/**
 * The bus the publishers of this process write to (T-188): every message goes to the connections of this process at once (the
 * in-process bus) and, when there is a relay, to the other instances through `dozor.realtime`. The relay drops the copy that comes
 * back to this process, so it is delivered here once. Listeners (the hub) see only the in-process bus, which the relay also feeds
 * with what other processes send; nothing received is ever sent on again.
 */
export class ClusterBus implements RealtimeBus {
  constructor(
    private readonly local: RealtimeBus,
    private readonly outbound: BusOutbound | null,
    private readonly onSendError: (error: unknown) => void,
  ) {}

  publish(message: BusMessage): void {
    this.local.publish(message);
    if (this.outbound === null) return;
    try {
      this.outbound.send(message);
    } catch (error) {
      // The local delivery is already queued; the other instances fall back to their periodic recheck.
      this.onSendError(error);
    }
  }

  subscribe(listener: BusListener): () => void {
    return this.local.subscribe(listener);
  }
}

/**
 * Delivery is asynchronous (never inside the call of the producer, which may still hold locks) and in publishing order. A listener
 * that throws is reported and does not stop the others.
 */
export class InProcessBus implements RealtimeBus {
  readonly #listeners = new Set<BusListener>();
  readonly #queue: BusMessage[] = [];
  #scheduled = false;

  constructor(private readonly onListenerError: (error: unknown) => void) {}

  publish(message: BusMessage): void {
    this.#queue.push(message);
    if (this.#scheduled) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#drain();
    });
  }

  subscribe(listener: BusListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #drain(): void {
    this.#scheduled = false;
    const batch = this.#queue.splice(0, this.#queue.length);
    for (const message of batch) {
      for (const listener of this.#listeners) {
        try {
          listener(message);
        } catch (error) {
          this.onListenerError(error);
        }
      }
    }
  }
}
