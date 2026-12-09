// One AMQP connection that comes back: on loss it reconnects with backoff, declares the topology again, reopens the confirm channel of
// the publisher and runs every registered setup (the consumers). A message is published only with a publisher confirm; while the
// connection is down a publish fails at once (the scheduler rolls its claim back and tries again on the next tick).
//
// Isolated channels (T-287, `isolated` option): a confirm channel of its own per name, with its own setup, for a publisher whose
// refusal must not cost the others (the realtime relay: a missing permission on dozor.realtime). The broker closes a channel, not the
// connection, on a channel-level error (ACCESS_REFUSED, NOT_FOUND): an isolated channel that closes is reopened alone with backoff,
// while the connection, the main publisher and the consumers stay up. A lost connection takes them all down and brings them all back.
import { type Channel, type ChannelModel, type ConfirmChannel, connect as amqpConnect, type Options } from 'amqplib';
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
/** Runs on an isolated channel each time it is opened, before it is used (declarations). */
export type ChannelSetup = (channel: Channel) => Promise<void>;

/** What a publisher needs of a channel: the confirmed publish and whether it can take one now. */
export interface Publisher {
  readonly connected: boolean;
  publish(messages: readonly OutgoingMessage[]): Promise<void>;
}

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
  /** Isolated confirm channels by name (publishOn, connectedOn), each with its setup. */
  readonly isolated?: Readonly<Record<string, ChannelSetup>>;
}

interface IsolatedChannel {
  readonly name: string;
  readonly setup: ChannelSetup;
  channel: ConfirmChannel | null;
  /** The connection an open is in progress on (null: none). Per connection: an open stuck on a lost one never blocks the next. */
  openingOn: ChannelModel | null;
  /** Reopenings since the last confirmed publish: the backoff grows while the broker keeps refusing. */
  attempt: number;
  /** The pending retry and the connection it is for: one of an older connection never blocks a retry on the current one. */
  timer: { readonly handle: NodeJS.Timeout; readonly model: ChannelModel } | null;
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
  readonly #isolated = new Map<string, IsolatedChannel>();

  constructor(options: BrokerOptions) {
    this.#options = options;
    for (const [name, setup] of Object.entries(options.isolated ?? {})) {
      this.#isolated.set(name, { name, setup, channel: null, openingOn: null, attempt: 0, timer: null });
    }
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
    await this.#confirmed(channel, messages);
  }

  /** Whether the isolated channel `name` is open (its connection up, its setup done, not closed by the broker since). */
  connectedOn(name: string): boolean {
    return this.#isolatedChannel(name).channel !== null;
  }

  /** `publish` on the isolated channel `name`: the same confirms and timeout; a refusal closes only that channel. */
  async publishOn(name: string, messages: readonly OutgoingMessage[]): Promise<void> {
    const isolated = this.#isolatedChannel(name);
    const channel = isolated.channel;
    if (channel === null) throw new BrokerUnavailableError('the channel is not open');
    await this.#confirmed(channel, messages);
    isolated.attempt = 0;
  }

  #isolatedChannel(name: string): IsolatedChannel {
    const isolated = this.#isolated.get(name);
    if (isolated === undefined) throw new RangeError(`no isolated channel ${name}`);
    return isolated;
  }

  async #confirmed(channel: ConfirmChannel, messages: readonly OutgoingMessage[]): Promise<void> {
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
    // A channel the broker closes (a refused publish) fails at once: amqplib calls every unconfirmed callback with an error on close.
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
    this.#dropIsolated(null);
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
        this.#dropIsolated(model);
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
      // Never fails the connect: an isolated channel that cannot open is retried alone (#openIsolated).
      for (const isolated of this.#isolated.values()) await this.#openIsolated(model, isolated);
      this.#options.logger.info('amqp.connected', {});
    } catch (error) {
      lost = true;
      if (this.#model === model) {
        this.#model = null;
        this.#publisher = null;
        this.#dropIsolated(model);
      }
      await model.close().catch(() => undefined);
      throw error;
    }
  }

  /** Opens the isolated channel on `model` unless it is open or opening there; a failure schedules the next try, never throws. */
  async #openIsolated(model: ChannelModel, isolated: IsolatedChannel): Promise<void> {
    if (this.#closed || this.#model !== model || isolated.channel !== null || isolated.openingOn === model) return;
    isolated.openingOn = model;
    let channel: ConfirmChannel | null = null;
    try {
      const opened = await model.createConfirmChannel();
      channel = opened;
      opened.on('error', (error: Error) => {
        this.#options.logger.warn('amqp.isolated_channel_error', { channel: isolated.name, reason: reason(error) });
      });
      // Closed by the broker (a refused publish or declaration) on a live connection: this channel alone comes back, after a backoff.
      opened.on('close', () => {
        if (isolated.channel === opened) isolated.channel = null;
        // amqplib closes the channels of a closing connection first and announces the connection's close right after, in the same
        // turn: decided a microtask later, a channel that went with its connection is neither warned about nor retried (the
        // reconnect brings it back).
        queueMicrotask(() => {
          if (this.#closed || this.#model !== model) return;
          this.#options.logger.warn('amqp.isolated_channel_closed', { channel: isolated.name });
          this.#scheduleIsolated(model, isolated);
        });
      });
      await isolated.setup(opened);
      if (this.#closed || this.#model !== model) {
        await opened.close().catch(() => undefined);
        return;
      }
      isolated.channel = opened;
    } catch (error) {
      // Not opening any more before the close below: a retry the close handler schedules must not find it still opening.
      if (isolated.openingOn === model) isolated.openingOn = null;
      this.#options.logger.warn('amqp.isolated_channel_failed', { channel: isolated.name, reason: reason(error) });
      // A channel that is still open is closed (its close handler schedules the retry); one that never opened is retried from here.
      if (channel === null) this.#scheduleIsolated(model, isolated);
      else await channel.close().catch(() => undefined);
    } finally {
      if (isolated.openingOn === model) isolated.openingOn = null;
    }
  }

  /** A retry of the isolated channel on `model`, after the backoff; nothing for a connection that is not the current one any more. */
  #scheduleIsolated(model: ChannelModel, isolated: IsolatedChannel): void {
    if (this.#closed || this.#model !== model) return;
    if (isolated.timer !== null) {
      if (isolated.timer.model === model) return;
      clearTimeout(isolated.timer.handle);
      isolated.timer = null;
    }
    isolated.attempt += 1;
    const delay = backoffDelay(isolated.attempt, this.#options.backoff ?? RECONNECT_BACKOFF, this.#options.random);
    const handle = setTimeout(() => {
      if (isolated.timer?.handle === handle) isolated.timer = null;
      void this.#openIsolated(model, isolated);
    }, delay);
    isolated.timer = { handle, model };
  }

  /**
   * `model` is gone: its isolated channels and their retries with it (the next connect opens them again). null: the broker closes,
   * everything goes.
   */
  #dropIsolated(model: ChannelModel | null): void {
    for (const isolated of this.#isolated.values()) {
      isolated.channel = null;
      if (isolated.timer !== null && (model === null || isolated.timer.model === model)) {
        clearTimeout(isolated.timer.handle);
        isolated.timer = null;
      }
    }
  }
}

/** The class and code of a broker error, never its text (a URL or a credential could be in it). */
export function reason(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' || typeof code === 'number' ? `${error.name}:${String(code)}` : error.name;
}
