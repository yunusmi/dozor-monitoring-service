// Test support of the realtime module (tests only): an in-memory stand-in of RabbitMQ for the relay, and raw WebSocket helpers.
// The broker keeps the part of AMQP the relay uses: a topic exchange where every queue is bound to `#`, server-named queues that live
// as long as their connection, publisher confirms, and headers that travel with the message.
import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';

interface Routed {
  readonly routingKey: string;
  readonly content: Buffer;
  readonly headers: Record<string, unknown>;
}

class MemoryChannel extends EventEmitter {
  #consumer: ((message: ConsumeMessage | null) => void) | null = null;
  #queue: string | null = null;
  closed = false;

  constructor(private readonly broker: MemoryBroker) {
    super();
  }

  assertExchange(): Promise<void> {
    return Promise.resolve();
  }

  assertQueue(): Promise<{ queue: string }> {
    this.#queue = this.broker.queueName();
    return Promise.resolve({ queue: this.#queue });
  }

  bindQueue(): Promise<void> {
    return Promise.resolve();
  }

  prefetch(): Promise<void> {
    return Promise.resolve();
  }

  consume(_queue: string, onMessage: (message: ConsumeMessage | null) => void): Promise<void> {
    this.#consumer = onMessage;
    this.broker.attach(this);
    return Promise.resolve();
  }

  ack(): void {
    if (this.closed) throw new Error('Channel closed');
  }

  publish(_exchange: string, routingKey: string, content: Buffer, options: { headers?: Record<string, unknown> }, confirm?: (error: unknown) => void): boolean {
    if (this.closed) throw Object.assign(new Error('Channel closed'), { name: 'IllegalOperationError' });
    this.broker.route({ routingKey, content: Buffer.from(content), headers: { ...(options.headers ?? {}) } });
    setImmediate(() => confirm?.(null));
    return true;
  }

  /** A delivery, later (like the network). */
  deliver(message: Routed): void {
    setImmediate(() => {
      if (this.closed) return;
      this.#consumer?.({
        content: message.content,
        fields: { routingKey: message.routingKey, deliveryTag: 1, redelivered: false, exchange: 'dozor.realtime', consumerTag: 'c' },
        properties: { headers: message.headers },
      } as unknown as ConsumeMessage);
    });
  }

  shut(): void {
    if (this.closed) return;
    this.closed = true;
    this.broker.detach(this);
    this.emit('close');
  }
}

class MemoryModel extends EventEmitter {
  readonly #channels: MemoryChannel[] = [];
  closed = false;

  constructor(private readonly broker: MemoryBroker) {
    super();
  }

  createConfirmChannel(): Promise<MemoryChannel> {
    const channel = new MemoryChannel(this.broker);
    this.#channels.push(channel);
    return Promise.resolve(channel);
  }

  close(): Promise<void> {
    this.drop();
    return Promise.resolve();
  }

  /** The connection ends (closed by the client, or the broker went away). */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const channel of this.#channels) channel.shut();
    this.broker.forget(this);
    this.emit('close');
  }
}

export class MemoryBroker {
  readonly #consumers = new Set<MemoryChannel>();
  readonly #models = new Set<MemoryModel>();
  #queues = 0;
  #up = true;
  /** Everything that was published, in order (as the broker saw it). */
  readonly published: Routed[] = [];

  /** amqplib's `connect`, for RelayOptions.connect. */
  readonly connect = (): Promise<ChannelModel> => {
    if (!this.#up) return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const model = new MemoryModel(this);
    this.#models.add(model);
    return Promise.resolve(model as unknown as ChannelModel);
  };

  get connections(): number {
    return this.#models.size;
  }

  queueName(): string {
    this.#queues += 1;
    return `amq.gen-${String(this.#queues)}`;
  }

  attach(channel: MemoryChannel): void {
    this.#consumers.add(channel);
  }

  detach(channel: MemoryChannel): void {
    this.#consumers.delete(channel);
  }

  forget(model: MemoryModel): void {
    this.#models.delete(model);
  }

  /** Every queue is bound to `#`: each consumer gets each message. */
  route(message: Routed): void {
    this.published.push(message);
    for (const channel of this.#consumers) channel.deliver(message);
  }

  /** A message of somebody else on the exchange (the worker, or a forgery). */
  inject(routingKey: string, body: unknown, headers: Record<string, unknown> = {}): void {
    this.route({ routingKey, content: Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), headers });
  }

  /** The broker goes away: every connection drops and new ones are refused until `up`. */
  down(): void {
    this.#up = false;
    for (const model of [...this.#models]) model.drop();
  }

  up(): void {
    this.#up = true;
  }
}

export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A raw connection: the parsed frames it received, and how it closed. */
export interface RawSocket {
  readonly ws: WebSocket;
  readonly got: unknown[];
  readonly closed: Promise<number>;
  readonly opened: Promise<void>;
  readonly isClosed: () => boolean;
}

export function rawSocket(url: string, headers: Record<string, string>): RawSocket {
  const ws = new WebSocket(url, { headers });
  const got: unknown[] = [];
  let done = false;
  ws.onmessage = (event) => got.push(JSON.parse(String(event.data)));
  ws.onerror = () => undefined;
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener('close', (event) => {
      done = true;
      resolve(event.code);
    }),
  );
  const opened = new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
  return { ws, got, closed, opened, isClosed: () => done };
}
