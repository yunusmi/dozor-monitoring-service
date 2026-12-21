// One HTTP/1.1 exchange over a socket that has passed the guard.
//
// node:http and not undici: undici 7 asserts its parser state inside socket events, where no try/catch of a caller
// can see it, so a server ended the whole process (paused parser and FIN or RST; socket destroyed, then aborted), and
// it reports a reset in the middle of a close-delimited body as a complete answer.
//
// Rules of this file, because an exception in any handler below ends the process:
//  - every handler runs inside `guarded`: an exception fails the exchange and closes the connection;
//  - response headers are read from `rawHeaders` into a Map. `headers`, `headersDistinct` and `trailersDistinct` build
//    plain objects from names the server chooses, and Node 22.12 throws on `constructor` or `__proto__` there;
//  - a body chunk costs time and memory in proportion to its own size only: one buffer grows by doubling, and once the
//    limit is reached the handler is removed (a socket that is destroyed still delivers what it has already read).
import { type IncomingMessage, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { NetworkError } from './errors.ts';

export interface WireRequest {
  readonly method: string;
  readonly path: string;
  // in this order and exactly as given
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly maxBytes: number;
}

export interface WireBody {
  readonly bytes: Buffer;
  readonly truncated: boolean;
}

export interface WireResponse {
  readonly status: number;
  readonly location: readonly string[];
  readonly contentEncoding: string;
  readonly body: Promise<WireBody>;
}

export const MAX_RESPONSE_HEADERS = 16_384;
const FIRST_BUFFER = 16_384;

type Fail = (error: Error) => void;

// Runs a handler; whatever it throws fails the exchange instead of ending the process.
function guarded<A extends unknown[]>(fail: Fail, handler: (...args: A) => void): (...args: A) => void {
  return (...args: A): void => {
    try {
      handler(...args);
    } catch (error) {
      fail(error instanceof Error ? error : new NetworkError('ERR_HANDLER'));
    }
  };
}

// Lower-case name -> values in the order of the answer. A Map: no name of the server can reach a prototype.
export function headerMap(raw: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] ?? '').toLowerCase();
    const values = map.get(name) ?? [];
    values.push(raw[i + 1] ?? '');
    map.set(name, values);
  }
  return map;
}

// The body in one buffer that grows by doubling, so a million one-byte chunks are a million small copies.
class Collector {
  #buffer: Buffer;
  #size = 0;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
    this.#buffer = Buffer.allocUnsafe(Math.min(max, FIRST_BUFFER));
  }

  // false: the chunk did not fit, the body is cut at the limit
  add(chunk: Buffer): boolean {
    const part = Math.min(chunk.length, this.#max - this.#size);
    if (this.#size + part > this.#buffer.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.#max, Math.max(this.#size + part, this.#buffer.length * 2)));
      this.#buffer.copy(grown, 0, 0, this.#size);
      this.#buffer = grown;
    }
    chunk.copy(this.#buffer, this.#size, 0, part);
    this.#size += part;
    return part === chunk.length;
  }

  bytes(): Buffer {
    return this.#buffer.subarray(0, this.#size);
  }
}

function collect(res: IncomingMessage, socket: Socket, maxBytes: number, failures: Fail[]): Promise<WireBody> {
  const body = new Promise<WireBody>((resolve, reject) => {
    const collector = new Collector(maxBytes);
    let done = false;
    const fail: Fail = (error) => {
      done = true;
      reject(error);
      socket.destroy();
    };
    const onData = guarded(fail, (chunk: Buffer) => {
      if (done) return;
      if (collector.add(chunk)) return;
      done = true;
      res.removeListener('data', onData);
      resolve({ bytes: collector.bytes(), truncated: true });
      socket.destroy();
    });
    res.on('data', onData);
    res.on(
      'end',
      guarded(fail, () => {
        if (res.complete) resolve({ bytes: collector.bytes(), truncated: false });
        else fail(new NetworkError('ECONNRESET'));
      }),
    );
    // A framed body that is complete has settled before a later reset can arrive; behind any other body a reset may hide
    // the rest of it, so every error is a failure.
    failures.push(fail);
    res.on('error', guarded(fail, fail));
    res.on('close', guarded(fail, () => fail(new NetworkError('ECONNRESET'))));
  });
  // nobody reads the body of a redirect
  body.catch(() => undefined);
  return body;
}

export function exchange(socket: Socket, request: WireRequest, onHeaders: () => void): Promise<WireResponse> {
  return new Promise<WireResponse>((resolve, reject) => {
    // a socket that is closed already would send no event at all, and the check would wait for its deadline
    if (socket.destroyed) {
      reject(new NetworkError('ECONNRESET'));
      return;
    }
    const failures: Fail[] = [];
    const fail: Fail = (error) => {
      reject(error);
      for (const bodyFailed of failures) bodyFailed(error);
      socket.destroy();
    };
    // From Node 26 on node:http refuses a socket that has unread bytes or a reset waiting when it would send the request (a
    // server that speaks first): the request is not sent and the exchange fails with ECONNRESET. Node cannot tell these bytes
    // from a reset, nor can this code. Bytes that come later, or that were read already, are parsed as the answer, as in Node 22.
    const req = httpRequest({
      // the checked connection; without an agent nothing is kept alive and nothing else is ever opened
      createConnection: () => socket,
      method: request.method,
      path: request.path,
      headers: request.headers.flat(),
      setHost: false,
      maxHeaderSize: MAX_RESPONSE_HEADERS,
      insecureHTTPParser: false,
    });
    req.on('error', guarded(fail, fail));
    req.on('close', guarded(fail, () => fail(new NetworkError('ECONNRESET'))));
    req.on('upgrade', guarded(fail, () => fail(new NetworkError('ERR_UNEXPECTED_UPGRADE'))));
    req.on(
      'response',
      guarded(fail, (res: IncomingMessage) => {
        onHeaders();
        const headers = headerMap(res.rawHeaders);
        resolve({
          status: res.statusCode ?? 0,
          location: headers.get('location') ?? [],
          contentEncoding: (headers.get('content-encoding') ?? []).join(','),
          body: collect(res, socket, request.maxBytes, failures),
        });
      }),
    );
    req.end();
  });
}
