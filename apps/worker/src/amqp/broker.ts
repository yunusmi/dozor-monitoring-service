// One AMQP connection that comes back: on loss it reconnects with backoff, declares the topology again, reopens the confirm channel of
// the publisher and runs every registered setup (the consumers). A message is published only with a publisher confirm; while the
// connection is down a publish fails at once (the scheduler rolls its claim back and tries again on the next tick).
import { type ChannelModel, type ConfirmChannel, connect as amqpConnect, type Options } from 'amqplib';
import { backoffDelay, type BackoffOptions, RECONNECT_BACKOFF } from '../backoff.ts';
import type { Logger } from '../logger.ts';
import { assertTopology } from './topology.ts';

export class BrokerUnavailableError extends Error {
  override readonly name = 'BrokerUnavailableError';
}

export interface OutgoingMessage {
  readonly exchange: string;
  readonly routingKey: string;
  readonly body: Buffer;
  readonly options: Options.Publish;
}

export type Setup = (model: ChannelModel) => Promise<void>;

export interface BrokerOptions {
  readonly url: string;
  readonly logger: Logger;
  /** Shown in the management UI. */
  readonly connectionName: string;
  readonly backoff?: BackoffOptions;
  readonly random?: () => number;
  readonly connect?: (url: string, socketOptions: object) => Promise<ChannelModel>;
  /** A publish whose confirms do not all arrive within this time fails (a blocked broker never hangs a caller). Default 5 s. */
  readonly confirmTimeoutMs?: number;
}

/**
 * Must stay shorter than the scheduler's claim scope (10 s): a blocked broker then fails the publish, with one warning, before the
 * scope times out, instead of the scope's timeout stacking on top of the pending publish at every tick.
 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5_000;

const HEARTBEAT_S = 15;
/** amqplib arms a connect timeout only from the socket option `timeout`; without it an unreachable broker stalls for the OS SYN timeout. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** `close` waits for a pending connect at most this long (the connect itself is bounded by CONNECT_TIMEOUT_MS). */
const CLOSE_WAIT_MS = 2_000;

/**
 * amqplib reads the heartbeat only from the URL query, not from the socket options. The URL is parsed (a password may contain
 * `&heartbeat=`); an explicit heartbeat in the query wins, the rest of the URL is kept. An unparsable URL is left to amqplib to refuse.
 */
export function withHeartbeat(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.searchParams.has('heartbeat')) return url;
  parsed.searchParams.set('heartbeat', String(HEARTBEAT_S));
  return parsed.href;
}

export class Broker {
  readonly #options: BrokerOptions;
  readonly #setups: Setup[] = [];
  #model: ChannelModel | null = null;
  #publisher: ConfirmChannel | null = null;
  #closed = false;
  #attempt = 0;
  #timer: NodeJS.Timeout | null = null;
  #connecting: Promise<void> | null = null;
  #firstConnect: { resolve: () => void; reject: (error: Error) => void } | null = null;

  constructor(options: BrokerOptions) {
    this.#options = options;
  }

  get connected(): boolean {
    return this.#publisher !== null;
  }

  /** Runs after every (re)connect, after the topology. Register before `start`. */
  onConnect(setup: Setup): void {
    this.#setups.push(setup);
  }

  /** Resolves on the first connection; retries with backoff until then, rejects only when closed first. */
  start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.#firstConnect = { resolve, reject };
      this.#tryConnect();
    });
  }

  /** Publishes and waits for the broker's confirm of every message; rejects if any is nacked, the channel is lost or the confirms time out. */
  async publish(messages: readonly OutgoingMessage[]): Promise<void> {
    const channel = this.#publisher;
    if (channel === null) throw new BrokerUnavailableError('the broker is not connected');
    const confirms: Promise<void>[] = [];
    for (const message of messages) {
      confirms.push(
        new Promise<void>((resolve, reject) => {
          channel.publish(message.exchange, message.routingKey, message.body, message.options, (error: unknown) => {
            if (error === null || error === undefined) resolve();
            else reject(new BrokerUnavailableError('the broker did not confirm a message'));
          });
        }),
      );
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new BrokerUnavailableError('the broker did not confirm in time')),
        this.#options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([Promise.all(confirms), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#firstConnect?.reject(new BrokerUnavailableError('closed before connecting'));
    this.#firstConnect = null;
    if (this.#connecting !== null) {
      // A connect still pending after the bound finishes on its own: it sees `#closed` and closes its connection.
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_WAIT_MS);
      });
      try {
        await Promise.race([this.#connecting.catch(() => undefined), bound]);
      } finally {
        clearTimeout(timer);
      }
    }
    const model = this.#model;
    this.#model = null;
    this.#publisher = null;
    if (model !== null) await model.close().catch(() => undefined);
  }

  #tryConnect(): void {
    if (this.#closed || this.#connecting !== null) return;
    this.#connecting = this.#connectOnce().then(
      () => {
        this.#connecting = null;
        this.#attempt = 0;
        this.#firstConnect?.resolve();
        this.#firstConnect = null;
      },
      (error: unknown) => {
        this.#connecting = null;
        this.#options.logger.warn('amqp.connect_failed', { attempt: this.#attempt + 1, reason: reason(error) });
        this.#schedule();
      },
    );
  }

  #schedule(): void {
    if (this.#closed || this.#timer !== null) return;
    this.#attempt += 1;
    const delay = backoffDelay(this.#attempt, this.#options.backoff ?? RECONNECT_BACKOFF, this.#options.random);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#tryConnect();
    }, delay);
  }

  async #connectOnce(): Promise<void> {
    const connect = this.#options.connect ?? ((url: string, socketOptions: object) => amqpConnect(url, socketOptions));
    const model = await connect(withHeartbeat(this.#options.url), {
      timeout: CONNECT_TIMEOUT_MS,
      clientProperties: { connection_name: this.#options.connectionName },
    });
    let lost = false;
    const onLost = (): void => {
      if (lost) return;
      lost = true;
      if (this.#model === model) {
        this.#model = null;
        this.#publisher = null;
      }
      if (!this.#closed) {
        this.#options.logger.warn('amqp.connection_lost', {});
        this.#schedule();
      }
    };
    model.on('error', (error: Error) => {
      this.#options.logger.warn('amqp.connection_error', { reason: reason(error) });
    });
    model.on('close', onLost);
    try {
      const publisher = await model.createConfirmChannel();
      publisher.on('error', (error: Error) => {
        this.#options.logger.warn('amqp.channel_error', { reason: reason(error) });
      });
      // A lost publisher channel on a live connection: drop the connection, the reconnect brings both back.
      publisher.on('close', () => {
        if (!lost && !this.#closed) void model.close().catch(() => undefined);
      });
      await assertTopology(publisher);
      if (this.#closed) throw new BrokerUnavailableError('closed while connecting');
      // The publisher first: a setup starts consumers, and their first deliveries may already need to publish (deferrals).
      this.#model = model;
      this.#publisher = publisher;
      for (const setup of this.#setups) await setup(model);
      this.#options.logger.info('amqp.connected', {});
    } catch (error) {
      lost = true;
      if (this.#model === model) {
        this.#model = null;
        this.#publisher = null;
      }
      await model.close().catch(() => undefined);
      throw error;
    }
  }
}

/** The class and code of a broker error, never its text (a URL or a credential could be in it). */
export function reason(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' || typeof code === 'number' ? `${error.name}:${String(code)}` : error.name;
}
