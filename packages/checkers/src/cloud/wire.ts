// One HTTP/1.1 exchange over a socket that has passed the guard.
//
// node:http and not undici: undici 7 asserts its parser state inside socket events, where no try/catch of a caller
// can see it, so a server ended the whole process (paused parser and FIN or RST; socket destroyed, then aborted), and
// it reports a reset in the middle of a close-delimited body as a complete answer. Here every event handler only
// stores a value or settles a promise, and the wire is always read to the cap: decoding happens afterwards.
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

// Content-Length or chunked: the end of the body is known without the end of the connection.
const isFramed = (res: IncomingMessage): boolean =>
  res.headers['content-length'] !== undefined || res.headers['transfer-encoding'] !== undefined || res.statusCode === 204 || res.statusCode === 304;

function collect(res: IncomingMessage, socket: Socket, maxBytes: number, onError: (listener: (error: Error) => void) => void): Promise<WireBody> {
  const chunks: Buffer[] = [];
  let size = 0;
  const body = new Promise<WireBody>((resolve, reject) => {
    res.on('data', (chunk: Buffer) => {
      const part = chunk.subarray(0, maxBytes - size);
      size += part.length;
      chunks.push(part);
      if (part.length < chunk.length) {
        resolve({ bytes: Buffer.concat(chunks), truncated: true });
        socket.destroy();
      }
    });
    res.on('end', () => {
      if (res.complete) resolve({ bytes: Buffer.concat(chunks), truncated: false });
      else reject(new NetworkError('ECONNRESET'));
    });
    const fail = (error: Error): void => {
      // a reset behind a complete framed body takes nothing away; behind any other body it may hide the rest of it
      if (!(res.complete && isFramed(res))) reject(error);
    };
    onError(fail);
    res.on('error', fail);
    res.on('close', () => reject(new NetworkError('ECONNRESET')));
  });
  // nobody reads the body of a redirect
  body.catch(() => undefined);
  return body;
}

export function exchange(socket: Socket, request: WireRequest, onHeaders: () => void): Promise<WireResponse> {
  return new Promise<WireResponse>((resolve, reject) => {
    const bodyFailed: ((error: Error) => void)[] = [];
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
    req.on('error', (error) => {
      reject(error);
      for (const fail of bodyFailed) fail(error);
    });
    req.on('close', () => reject(new NetworkError('ECONNRESET')));
    req.on('upgrade', (_res, upgraded) => {
      reject(new NetworkError('ERR_UNEXPECTED_UPGRADE'));
      upgraded.destroy();
    });
    req.on('response', (res) => {
      onHeaders();
      resolve({
        status: res.statusCode ?? 0,
        location: res.headersDistinct.location ?? [],
        contentEncoding: (res.headersDistinct['content-encoding'] ?? []).join(','),
        body: collect(res, socket, request.maxBytes, (listener) => bodyFailed.push(listener)),
      });
    });
    req.end();
  });
}
