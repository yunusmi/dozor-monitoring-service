// One connection to a broker: one request at a time, answers as bounded frames. No retries and no reconnects; the only
// timers are those of the scope.
import type { Socket } from 'node:net';
import { ByteSink } from '../node/shared/bytes.ts';
import { CheckFailure, networkFailure, toFailure } from '../node/shared/failure.ts';
import type { Api, Call } from './wire.ts';
import { API, MAX_FRAME_BYTES, frame } from './wire.ts';

/** Pieces of one frame: a peer that sends single bytes is given up long before the size limit. */
export const MAX_CHUNKS = 65_536;

const ALLOWED: ReadonlyMap<number, number> = new Map(Object.values(API).map((api) => [api.key, api.version]));

interface Waiting {
  readonly correlationId: number;
  readonly resolve: (body: Buffer) => void;
  readonly reject: (failure: CheckFailure) => void;
}

export class KafkaConnection {
  private readonly socket: Socket;
  private waiting: Waiting | null = null;
  private failure: CheckFailure | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastId = 0;
  private readonly sizeBytes = Buffer.alloc(4);
  private sizeRead = 0;
  private body: ByteSink | null = null;
  private bodySize = 0;
  private chunks = 0;

  constructor(socket: Socket) {
    this.socket = socket;
    if (socket.destroyed) this.fail(new CheckFailure('connection_closed'));
    // Everything here runs inside socket events, where a throw ends the process.
    socket.on('data', (chunk: Buffer) => {
      if (this.failure !== null) return;
      try {
        this.receive(chunk);
      } catch (error) {
        this.fail(toFailure(error));
      }
    });
    socket.on('error', (error) => this.fail(networkFailure(error)));
    socket.on('end', () => this.fail(new CheckFailure('connection_closed')));
    socket.on('close', () => this.fail(new CheckFailure('connection_closed')));
  }

  get failed(): boolean {
    return this.failure !== null;
  }

  fail(failure: CheckFailure): void {
    if (this.failure !== null) return;
    this.failure = failure;
    this.body = null;
    this.socket.destroy();
    this.waiting?.reject(failure);
    this.waiting = null;
  }

  /** Requests of several callers are sent one after another. */
  call<Request, Response>(call: Call<Request, Response>, request: Request): Promise<Response> {
    const answer = this.queue.then(async () => {
      const body = await this.exchange(call.api, call.request(request));
      try {
        return call.read(body);
      } catch (error) {
        // An answer that cannot be read leaves nothing to trust on this connection.
        const failure = toFailure(error);
        this.fail(failure);
        throw failure;
      }
    });
    this.queue = answer.catch(() => undefined);
    return answer;
  }

  private exchange(api: Api, body: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.failure !== null) {
        reject(this.failure);
        return;
      }
      this.lastId += 1;
      this.waiting = { correlationId: this.lastId, resolve, reject };
      this.send(frame(api, this.lastId, body));
    });
  }

  /** The only place where bytes leave. What they are is read from the bytes, not from the caller. */
  private send(bytes: Buffer): void {
    if (ALLOWED.get(bytes.readInt16BE(4)) !== bytes.readInt16BE(6)) {
      this.fail(new CheckFailure('internal_error'));
      return;
    }
    this.socket.write(bytes);
  }

  private receive(chunk: Buffer): void {
    let at = 0;
    this.chunks += 1;
    if (this.chunks > MAX_CHUNKS) throw new CheckFailure('too_large', { what: 'chunks' });
    while (at < chunk.length) {
      // Nothing was asked for: there is nothing this could be the answer to.
      if (this.waiting === null) throw new CheckFailure('bad_response', { what: 'unexpected' });
      if (this.body === null) {
        const part = chunk.subarray(at, at + 4 - this.sizeRead);
        part.copy(this.sizeBytes, this.sizeRead);
        this.sizeRead += part.length;
        at += part.length;
        if (this.sizeRead < 4) return;
        this.bodySize = this.sizeBytes.readInt32BE(0);
        if (this.bodySize < 4) throw new CheckFailure('bad_response', { what: 'frame' });
        if (this.bodySize > MAX_FRAME_BYTES) throw new CheckFailure('too_large', { what: 'frame' });
        this.body = new ByteSink(this.bodySize);
      }
      const { body } = this;
      const part = chunk.subarray(at, at + this.bodySize - body.length);
      body.push(part);
      at += part.length;
      if (body.length === this.bodySize) this.complete(body.bytes());
    }
  }

  private complete(bytes: Buffer): void {
    const { waiting } = this;
    this.body = null;
    this.sizeRead = 0;
    this.chunks = 0;
    if (waiting === null || bytes.readInt32BE(0) !== waiting.correlationId) throw new CheckFailure('bad_response', { what: 'correlation' });
    this.waiting = null;
    waiting.resolve(bytes.subarray(4));
  }
}
