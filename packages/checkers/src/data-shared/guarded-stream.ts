// The stream a driver gets instead of its socket. Bytes of the server pass a guard first; what the guard refuses never
// reaches the driver. Nothing a server sends may throw, loop or allocate inside a driver.
import { Socket } from 'node:net';

// too_costly: correct, but the computation it asks for is above a limit of the checker.
export type Violation = 'bad_response' | 'response_too_large' | 'auth_unsupported' | 'too_costly';

// Thrown by a guard. It carries a code and no text of the server.
export class GuardError extends Error {
  readonly violation: Violation;
  constructor(violation: Violation) {
    super(violation);
    this.name = 'GuardError';
    this.violation = violation;
  }
}

export interface Guard {
  // Takes bytes of the server, returns the complete and validated pieces the driver may see. Throws GuardError.
  incoming(chunk: Buffer): Buffer[];
  // Takes bytes of the driver, returns what is really sent. Throws GuardError.
  outgoing(chunk: Buffer): Buffer;
}

// Appends in amortised constant time: a server that sends one byte per packet must not cost quadratic copying.
export class ByteQueue {
  #buffer = Buffer.alloc(256);
  #start = 0;
  #end = 0;

  get length(): number {
    return this.#end - this.#start;
  }

  append(chunk: Buffer): void {
    if (this.#end + chunk.length > this.#buffer.length) {
      const kept = this.length;
      const target = kept + chunk.length > this.#buffer.length / 2 ? Math.max(this.#buffer.length * 2, kept + chunk.length) : this.#buffer.length;
      const grown = Buffer.alloc(target);
      this.#buffer.copy(grown, 0, this.#start, this.#end);
      this.#buffer = grown;
      this.#start = 0;
      this.#end = kept;
    }
    chunk.copy(this.#buffer, this.#end);
    this.#end += chunk.length;
  }

  // A view of the pending bytes, valid until the next append.
  peek(): Buffer {
    return this.#buffer.subarray(this.#start, this.#end);
  }

  // Removes the first bytes and returns a copy of them.
  take(count: number): Buffer {
    const out = Buffer.from(this.#buffer.subarray(this.#start, this.#start + count));
    this.#start += count;
    if (this.#start === this.#end) {
      this.#start = 0;
      this.#end = 0;
    }
    return out;
  }
}

// Extends net.Socket because the drivers are typed and written for it; it never has a handle of its own. Pieces are handed
// straight to the 'data' listeners, so that an exception of the driver's parser is caught here and not by the process.
export class GuardedStream extends Socket {
  readonly #inner: Socket;
  readonly #guard: Guard;
  #reading = false;
  #violation: Violation | null = null;

  constructor(inner: Socket, guard: Guard) {
    super();
    this.#inner = inner;
    this.#guard = guard;
    this.on('error', () => undefined);
    inner.on('error', (error) => this.destroy(error));
    inner.on('close', () => this.destroy());
    // a server that stopped talking has nothing more to say to us: a half-open connection is a closed one
    inner.on('end', () => this.destroy());
    if (inner.destroyed) process.nextTick(() => this.destroy());
  }

  // Why the stream was cut, null while the server behaved.
  get violation(): Violation | null {
    return this.#violation;
  }

  // The bytes of the server are read only after the driver sent something: until then they wait in the kernel.
  start(): void {
    if (this.#reading || this.destroyed) return;
    this.#reading = true;
    this.#inner.on('data', (chunk: Buffer | string) => this.#receive(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    this.#inner.resume();
  }

  #receive(chunk: Buffer): void {
    if (this.destroyed || this.#violation !== null) return;
    let pieces: Buffer[];
    try {
      pieces = this.#guard.incoming(chunk);
    } catch (error) {
      this.#cut(error);
      return;
    }
    for (const piece of pieces) {
      if (this.destroyed) return;
      try {
        this.emit('data', piece);
      } catch {
        // the guard let something through the driver cannot parse: the run fails, the process lives
        this.#cut(new GuardError('bad_response'));
      }
    }
  }

  #cut(error: unknown): void {
    this.#violation ??= error instanceof GuardError ? error.violation : 'bad_response';
    this.#inner.destroy();
    this.destroy(new Error(this.#violation));
  }

  // Nothing is ever pushed: pieces are small, bounded by the guard and delivered at once.
  override _read(): void {
    return;
  }

  #send(chunk: Buffer): void {
    if (this.#inner.destroyed || !this.#inner.writable) return;
    const bytes = this.#guard.outgoing(chunk);
    if (bytes.length > 0) this.#inner.write(bytes);
    this.start();
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      this.#send(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk);
      callback();
    } catch (error) {
      this.#cut(error);
      callback();
    }
  }

  override _writev(chunks: { chunk: Buffer | string; encoding: BufferEncoding }[], callback: (error?: Error | null) => void): void {
    const all = Buffer.concat(chunks.map(({ chunk, encoding }) => (typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)));
    this._write(all, 'utf8', callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    callback();
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.#inner.destroy();
    super._destroy(error, (failure) => callback(failure ?? null));
  }

  // The connection is already open: a driver that "connects" only gets the event it waits for.
  override connect(): this {
    process.nextTick(() => {
      if (!this.destroyed) this.emit('connect');
    });
    return this;
  }

  override setNoDelay(): this {
    return this;
  }

  override setKeepAlive(): this {
    return this;
  }

  override setTimeout(): this {
    return this;
  }

  override ref(): this {
    return this;
  }

  override unref(): this {
    return this;
  }
}
