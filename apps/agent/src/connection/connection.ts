// The one connection of the agent: an outgoing WSS connection to the gateway of its region, with the agent token in the
// Authorization header. TLS is verified (explicitly: NODE_TLS_REJECT_UNAUTHORIZED of the environment cannot switch it off), no
// redirect is followed (it would take the token elsewhere), no compression is accepted, and every frame of the server is
// bounded. The agent never listens on a port.
//
// Results leave the buffer only when the server has them: after a batch the agent sends a ping, and the pong of the server
// (its WebSocket answers a ping after it has read every frame sent before it) acknowledges the batch. The contract has no
// acknowledgement of its own (asked of T-070); a connection that ends first sends the batch again.
import { rootCertificates } from 'node:tls';
import WebSocket from 'ws';
import type { AgentToServer } from '@dozor/contracts/agent-protocol';
import type { Logger } from '../log/log.ts';
import type { Secret } from '../log/redaction.ts';
import { decodeServerMessage, encodeAgentMessage, MAX_SERVER_MESSAGE_BYTES, type DecodeOptions, type ServerMessage } from '../protocol/messages.ts';
import type { ResultBuffer } from '../results/buffer.ts';
import { Backoff, DEFAULT_BACKOFF, type BackoffPolicy } from './backoff.ts';

export interface ConnectionTimings {
  readonly heartbeatMs: number;
  /** A ping without a pong this long ends the connection: it is dead. */
  readonly pongTimeoutMs: number;
  readonly handshakeTimeoutMs: number;
}

/** The contract: a heartbeat every 15 s (AGENT_HEARTBEAT_INTERVAL_S); silent for 60 s is "unavailable". */
export const DEFAULT_TIMINGS: ConnectionTimings = Object.freeze({ heartbeatMs: 15_000, pongTimeoutMs: 30_000, handshakeTimeoutMs: 15_000 });

/** Results in flight at most, together: by count, and by bytes (no new batch starts at or above WINDOW_BYTES). */
export const WINDOW_COUNT = 500;
export const WINDOW_BYTES = 4 * 1024 * 1024;
const BATCH_COUNT = 100;
/** Bytes queued in the socket above which the agent waits before it sends more. */
const SOCKET_HIGH_WATER = 1024 * 1024;

export interface ConnectionOptions {
  readonly url: string;
  readonly token: Secret<string>;
  /** PEM of an extra authority (DOZOR_CA_FILE), trusted besides the roots of Node; null: the roots of Node only. */
  readonly ca: string | null;
  readonly buffer: ResultBuffer;
  readonly hello: () => AgentToServer;
  readonly onMessage: (message: ServerMessage) => void;
  readonly log: Logger;
  readonly backoff?: BackoffPolicy;
  readonly timings?: ConnectionTimings;
  readonly random?: () => number;
  readonly decode?: DecodeOptions;
}

/** `ca` of Node replaces the built-in roots: an extra authority is added to them, never instead of them. */
export function trustedAuthorities(extra: string): string[] {
  return [...rootCertificates, extra];
}

export type ConnectionState ='idle' | 'connecting' | 'open' | 'waiting' | 'stopped';

export class Connection {
  private socket: WebSocket | null = null;
  private stateValue: ConnectionState = 'idle';
  private readonly backoff: Backoff;
  private readonly timings: ConnectionTimings;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private openedAt = 0;
  private pingSeq = 0;
  /** Ping id -> results it acknowledges, with the time the ping went out; in the order of sending. */
  private readonly unacked = new Map<number, { readonly seqs: readonly number[]; readonly at: number }>();
  private flushing = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private batchesValue = 0;
  private readonly waiters = new Set<() => void>();
  private connectsValue = 0;

  constructor(private readonly options: ConnectionOptions) {
    const url = new URL(options.url);
    // the token is never sent over anything but TLS, and never in a URL
    if (url.protocol !== 'wss:' || url.username !== '' || url.password !== '' || url.search !== '') throw new RangeError('the agent connects to wss://host/agent only');
    this.backoff = new Backoff(options.backoff ?? DEFAULT_BACKOFF, options.random);
    this.timings = options.timings ?? DEFAULT_TIMINGS;
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  /** How many times a connection was opened (for tests and logs). */
  get connects(): number {
    return this.connectsValue;
  }

  start(): void {
    if (this.stateValue !== 'idle') return;
    this.connect();
  }

  /** Sends a message that is not a result (heartbeat, discovery); false when there is no open connection or it is invalid. */
  send(message: AgentToServer): boolean {
    const socket = this.socket;
    if (socket === null || this.stateValue !== 'open' || socket.readyState !== WebSocket.OPEN) return false;
    const text = encodeAgentMessage(message);
    if (text === null) {
      this.options.log.error('protocol.message_refused', { type: message.type });
      return false;
    }
    socket.send(text);
    return true;
  }

  /** Sends what the buffer holds, now (also called by the agent when a new result arrives). */
  flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    try {
      this.flushOnce();
    } finally {
      this.flushing = false;
    }
  }

  /** Resolves when the buffer is empty (everything acknowledged) or after `ms`. */
  async drained(ms: number): Promise<boolean> {
    if (this.options.buffer.size === 0) return true;
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        if (this.options.buffer.size !== 0) return;
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        resolve(this.options.buffer.size === 0);
      }, ms);
      this.waiters.add(done);
    });
  }

  /** Closes the connection for good. */
  stop(): void {
    this.stateValue = 'stopped';
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.removeAllListeners('message');
      // 1001: going away
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, 'agent stopping');
      else socket.terminate();
      const kill = setTimeout(() => socket.terminate(), 2000);
      socket.once('close', () => clearTimeout(kill));
    }
    this.unacked.clear();
    this.options.buffer.requeue();
  }

  private connect(): void {
    if (this.stateValue === 'stopped') return;
    this.stateValue = 'connecting';
    const socket = new WebSocket(this.options.url, {
      headers: { Authorization: `Bearer ${this.options.token.expose()}` },
      // explicit: undefined would let NODE_TLS_REJECT_UNAUTHORIZED decide
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(this.options.ca !== null ? { ca: trustedAuthorities(this.options.ca) } : {}),
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_SERVER_MESSAGE_BYTES,
      handshakeTimeout: this.timings.handshakeTimeoutMs,
    });
    this.socket = socket;
    socket.on('open', () => this.opened(socket));
    socket.on('message', (data: WebSocket.RawData, isBinary: boolean) => this.received(data, isBinary));
    socket.on('pong', (data: Buffer) => this.ponged(data));
    socket.on('error', (error: Error) => this.failed(error));
    socket.on('close', (code: number) => this.closed(socket, code));
  }

  private opened(socket: WebSocket): void {
    if (this.socket !== socket || this.stateValue === 'stopped') return;
    this.stateValue = 'open';
    this.openedAt = Date.now();
    this.connectsValue += 1;
    this.options.log.info('connection.open', { host: new URL(this.options.url).host });
    this.send(this.options.hello());
    this.heartbeatTimer = setInterval(() => this.beat(), this.timings.heartbeatMs);
    this.flush();
  }

  private beat(): void {
    if (!this.send({ type: 'heartbeat' })) return;
    // a pong that does not come within the bound: the connection is dead
    const now = Date.now();
    for (const { at } of this.unacked.values()) {
      if (now - at > this.timings.pongTimeoutMs) {
        this.options.log.warn('connection.pong_timeout', {});
        this.socket?.terminate();
        return;
      }
    }
    // a ping of its own keeps the check of liveness going while no result is sent
    this.ping([]);
  }

  private received(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) {
      this.options.log.warn('protocol.refused', { reason: 'binary' });
      return;
    }
    const message = decodeServerMessage(data, this.options.decode);
    if (message.type === 'refused') {
      this.options.log.warn('protocol.refused', { reason: message.reason });
      return;
    }
    this.options.onMessage(message);
  }

  private ping(seqs: readonly number[]): void {
    const socket = this.socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    this.pingSeq = (this.pingSeq + 1) % 0xffffffff;
    const id = Buffer.alloc(4);
    id.writeUInt32BE(this.pingSeq);
    this.unacked.set(this.pingSeq, { seqs, at: Date.now() });
    socket.ping(id);
  }

  private ponged(data: Buffer): void {
    if (data.length !== 4) return;
    const id = data.readUInt32BE(0);
    if (!this.unacked.has(id)) return;
    // a pong answers every ping sent before it as well: frames are read in order (the map keeps the order of sending)
    for (const [key, value] of [...this.unacked]) {
      this.options.buffer.ack(value.seqs);
      this.unacked.delete(key);
      if (key === id) break;
    }
    for (const waiter of [...this.waiters]) waiter();
    this.flush();
  }

  /**
   * Sends batches while the window has room (count and bytes in flight) and the socket is not backed up. A full window waits
   * for a pong, which flushes again; only a backed-up socket needs a timer, and there is at most one such timer.
   */
  private flushOnce(): void {
    const socket = this.socket;
    if (socket === null || this.stateValue !== 'open' || socket.readyState !== WebSocket.OPEN) return;
    const { buffer } = this.options;
    while (buffer.pending > 0 && buffer.inFlight < WINDOW_COUNT && buffer.inFlightBytes < WINDOW_BYTES) {
      if (socket.bufferedAmount >= SOCKET_HIGH_WATER) {
        this.retryLater();
        return;
      }
      this.batchesValue += 1;
      // at least one result: a single one may take the bytes in flight above the window by its own size
      const batch = buffer.take(Math.min(BATCH_COUNT, WINDOW_COUNT - buffer.inFlight), WINDOW_BYTES - buffer.inFlightBytes);
      if (batch.length === 0) return;
      for (const item of batch) socket.send(item.text);
      this.ping(batch.map((item) => item.seq));
    }
  }

  private retryLater(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush();
    }, 50);
    this.retryTimer.unref();
  }

  /** How many batches were taken from the buffer (for tests). */
  get batches(): number {
    return this.batchesValue;
  }

  private failed(error: Error): void {
    const status = /Unexpected server response: (\d{3})/.exec(error.message)?.[1];
    const code = 'code' in error && typeof error.code === 'string' ? error.code : null;
    if (status === '401' || status === '403') {
      this.backoff.refused();
      this.options.log.error('connection.token_refused', { status: Number(status) });
    } else {
      // the code only: a message may quote things that do not belong in a log
      this.options.log.warn('connection.error', { code, status: status === undefined ? null : Number(status) });
    }
  }

  private closed(socket: WebSocket, code: number): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.stopHeartbeat();
    this.unacked.clear();
    // what was not acknowledged goes again, in its order
    this.options.buffer.requeue();
    if (this.stateValue === 'stopped') return;
    const up = this.stateValue === 'open' ? Date.now() - this.openedAt : 0;
    this.backoff.connectionEnded(up);
    const delay = this.backoff.next();
    this.stateValue = 'waiting';
    this.options.log.info('connection.closed', { code, up_ms: up, retry_in_ms: delay, attempt: this.backoff.attempts });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}
