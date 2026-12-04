// The bus between the producers of events and the gateways. Today one process: an in-process bus. With several API instances and the
// worker (T-035) the same interface is backed by RabbitMQ (README.md, "Feeding from the worker"): every instance consumes every
// message and its gateway delivers it to its own connections. Only committed facts ever enter the bus.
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
