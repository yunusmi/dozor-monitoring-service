// One GET over a socket of the scope. node:http and not undici: undici asserts its parser state inside socket events,
// where a server can end the process, and it reports a reset inside a close-delimited body as a complete answer.
// Nothing is kept alive, nothing is decompressed, redirects are refused; headers and body are bounded while received.
//
// Every handler runs inside a socket event, where a throw ends the process: all of them are wrapped, and the headers are
// read from rawHeaders only (the objects of node throw on names like `constructor` and `__proto__`).
import { type IncomingMessage, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { ByteSink } from './bytes.ts';
import { CheckFailure, networkFailure, toFailure } from './failure.ts';
import type { Scope, TlsSettings } from './scope.ts';

export interface HttpAnswer {
  readonly status: number;
  readonly body: Buffer;
  /** Time of the server from its Date header, null when it is missing or unreadable. */
  readonly serverNowMs: number | null;
}

export interface HttpRequest {
  readonly url: URL;
  /** Used for https only. */
  readonly tls: TlsSettings;
  readonly headers: Readonly<Record<string, string>>;
  readonly maxBodyBytes: number;
}

export const MAX_HEADER_BYTES = 32_768;
/** Pieces of a body: 8 MiB in network segments are some 6000. */
export const MAX_CHUNKS = 65_536;

/** Values by lower-case name; a name sent more than once has more than one value. */
export function headerMap(raw: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] ?? '').toLowerCase();
    const value = raw[i + 1] ?? '';
    const values = map.get(name);
    if (values === undefined) map.set(name, [value]);
    else values.push(value);
  }
  return map;
}

function parseDate(values: readonly string[] | undefined): number | null {
  const value = values?.length === 1 ? values[0] : undefined;
  if (value === undefined || !/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/** What makes an answer unusable before its body is read. */
function refusal(status: number, headers: ReadonlyMap<string, readonly string[]>, maxBodyBytes: number): CheckFailure | null {
  if (status >= 300 && status < 400) return new CheckFailure('redirect_refused', { status });
  if (headers.get('content-encoding')?.some((v) => v.toLowerCase() !== 'identity') === true) {
    return new CheckFailure('bad_response', { what: 'encoding' });
  }
  if (headers.get('content-length')?.some((v) => Number(v) > maxBodyBytes) === true) {
    return new CheckFailure('too_large', { max_bytes: maxBodyBytes });
  }
  return null;
}

function exchange(socket: Socket, request: HttpRequest): Promise<HttpAnswer> {
  return new Promise<HttpAnswer>((resolve, reject) => {
    // A socket that is already gone gives no event at all.
    if (socket.destroyed) {
      reject(new CheckFailure('connection_closed'));
      return;
    }
    let done = false;
    const fail = (failure: CheckFailure): void => {
      done = true;
      reject(failure);
      socket.destroy();
    };
    const guarded =
      <A extends readonly unknown[]>(handler: (...args: A) => void) =>
      (...args: A): void => {
        try {
          if (!done) handler(...args);
        } catch (error) {
          fail(toFailure(error));
        }
      };
    // Before node:http gets the socket: behind a close-delimited body a reset must be seen as a reset, because node
    // finishes the message on any error.
    socket.on(
      'error',
      guarded((error: Error) => fail(networkFailure(error))),
    );

    const read = (res: IncomingMessage): void => {
      const status = res.statusCode ?? 0;
      const headers = headerMap(res.rawHeaders);
      const refused = refusal(status, headers, request.maxBodyBytes);
      if (refused !== null) throw refused;
      const sink = new ByteSink(request.maxBodyBytes);
      let chunks = 0;
      const onData = guarded((chunk: Buffer) => {
        chunks += 1;
        if (chunks > MAX_CHUNKS || !sink.push(chunk)) {
          // The parser goes on with what it has read already: from here on nothing is called any more.
          res.removeListener('data', onData);
          throw new CheckFailure('too_large', { max_bytes: request.maxBodyBytes });
        }
      });
      res.on('data', onData);
      res.on(
        'end',
        guarded(() => {
          if (!res.complete) throw new CheckFailure('connection_closed');
          done = true;
          resolve({ status, body: sink.bytes(), serverNowMs: parseDate(headers.get('date')) });
        }),
      );
      res.on(
        'close',
        guarded(() => fail(new CheckFailure('connection_closed'))),
      );
    };

    const { url } = request;
    const req = httpRequest({
      createConnection: () => socket,
      method: 'GET',
      path: url.pathname + url.search,
      headers: { ...request.headers, host: url.host, 'accept-encoding': 'identity', 'user-agent': 'dozor', connection: 'close' },
      setHost: false,
      maxHeaderSize: MAX_HEADER_BYTES,
      // Explicit: otherwise the options of the process would decide.
      insecureHTTPParser: false,
    });
    const onError = guarded((error: Error) => fail(networkFailure(error)));
    req.on('error', onError);
    let answered = false;
    req.on(
      'close',
      // With an answer its own events decide: `close` of the request may come before `end` of the answer.
      guarded(() => {
        if (!answered) fail(new CheckFailure('connection_closed'));
      }),
    );
    req.on(
      'upgrade',
      guarded(() => fail(new CheckFailure('bad_response', { what: 'upgrade' }))),
    );
    req.on('response', (res) => {
      answered = true;
      res.on('error', onError);
      guarded(read)(res);
    });
    req.end();
  });
}

export async function httpGet(scope: Scope, request: HttpRequest): Promise<HttpAnswer> {
  const { url } = request;
  const secure = url.protocol === 'https:';
  const port = url.port === '' ? (secure ? 443 : 80) : Number(url.port);
  const socket = await scope.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port }, secure ? request.tls : null);
  try {
    return await scope.race(exchange(socket, request));
  } finally {
    socket.destroy();
  }
}
