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
  /** Whether these first bytes are those of the answer that was asked for; asked when there are more than maxBodyBytes. */
  readonly begins: (start: Buffer) => boolean;
}

export const MAX_HEADER_BYTES = 32_768;
/**
 * Pieces of a body: 8 MiB in network segments are some 6000. A piece is what node:http hands over in one 'data' event: up
 * to Node 26.13.1 at least one per HTTP chunk (a million one-byte chunks are a million events), from 26.15.1 (the minimum of
 * engines) on the parser joins the body of one socket read into one event, on Linux as on Windows, so only a server that
 * sends its body in that many separate reads reaches the limit. Either way the limit holds; only the outcome differs.
 */
export const MAX_CHUNKS = 65_536;

const NEEDED = ['content-encoding', 'content-length', 'transfer-encoding', 'date'];

/** Values of the headers that are looked at; one sent more than once has more than one. Other names never become a key. */
export function headerMap(raw: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const sent = (raw[i] ?? '').toLowerCase();
    const name = NEEDED.find((n) => n === sent);
    if (name === undefined) continue;
    const values = map.get(name);
    if (values === undefined) map.set(name, [raw[i + 1] ?? '']);
    else values.push(raw[i + 1] ?? '');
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
function refusal(status: number, headers: ReadonlyMap<string, readonly string[]>): CheckFailure | null {
  if (status >= 300 && status < 400) return new CheckFailure('redirect_refused', { status });
  if (headers.get('content-encoding')?.some((v) => v.toLowerCase() !== 'identity') === true) {
    return new CheckFailure('bad_response', { what: 'encoding' });
  }
  // A body that ends with the connection cannot be told from one that was cut: half of a page would look complete.
  // Space and tab only, like the parser: for it `chunked` with a no-break space is another encoding, without an end of its own.
  const chunked = headers.get('transfer-encoding')?.some((v) => /^[ \t]*chunked[ \t]*$/i.test(v)) === true;
  if (!chunked && headers.get('content-length') === undefined) return new CheckFailure('bad_response', { what: 'framing' });
  return null;
}

/** The body of the answer as node:http hands it over, bounded in bytes and in pieces. */
export class BodyLimit {
  readonly #sink: ByteSink;
  readonly #max: number;
  readonly #begins: (start: Buffer) => boolean;
  #pieces = 0;

  constructor(maxBytes: number, begins: (start: Buffer) => boolean) {
    this.#sink = new ByteSink(maxBytes);
    this.#max = maxBytes;
    this.#begins = begins;
  }

  /** null: go on reading. A failure: the limit is passed, nothing more may be read. */
  add(piece: Buffer): CheckFailure | null {
    this.#pieces += 1;
    const full = !this.#sink.push(piece);
    if (this.#pieces <= MAX_CHUNKS && !full) return null;
    if (full) this.#sink.push(piece.subarray(0, this.#max - this.#sink.length));
    // Only the beginning of the right answer makes its size a limit of the checker. Anything else is a wrong answer.
    if (full && this.#begins(this.#sink.bytes())) return new CheckFailure('too_large', { max_bytes: this.#max });
    return new CheckFailure('bad_response', { what: full ? 'size' : 'chunks' });
  }

  bytes(): Buffer {
    return this.#sink.bytes();
  }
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
    // Before node:http gets the socket: node finishes the message on any error, so a reset must be seen here first.
    socket.on(
      'error',
      guarded((error: Error) => fail(networkFailure(error))),
    );

    // Also before node:http. The header cannot always tell how the parser reads the body: the parser of Node 22 takes `chunked`
    // with a tab behind it for another encoding, that of Node 26 for `chunked` (RFC 9110: the tab is white space around the
    // value), and the tab is not in the headers any more. But a body with an end of its own has ended here.
    let response: IncomingMessage | null = null;
    let cutByClose = false;
    socket.on(
      'end',
      guarded(() => {
        cutByClose = response !== null && !response.complete;
      }),
    );

    const read = (res: IncomingMessage): void => {
      response = res;
      const status = res.statusCode ?? 0;
      const headers = headerMap(res.rawHeaders);
      // The status comes before the size: the large error page of a proxy is an error, not a limit of the checker.
      if (status !== 200 && !(status >= 300 && status < 400)) {
        done = true;
        resolve({ status, body: Buffer.alloc(0), serverNowMs: null });
        socket.destroy();
        return;
      }
      const refused = refusal(status, headers);
      if (refused !== null) throw refused;
      const body = new BodyLimit(request.maxBodyBytes, request.begins);
      const onData = guarded((chunk: Buffer) => {
        const over = body.add(chunk);
        if (over === null) return;
        // The parser goes on with what it has read already: from here on nothing is called any more.
        res.removeListener('data', onData);
        throw over;
      });
      res.on('data', onData);
      res.on(
        'end',
        guarded(() => {
          if (!res.complete) throw new CheckFailure('connection_closed');
          if (cutByClose) throw new CheckFailure('bad_response', { what: 'framing' });
          done = true;
          resolve({ status, body: body.bytes(), serverNowMs: parseDate(headers.get('date')) });
        }),
      );
      res.on(
        'close',
        guarded(() => fail(new CheckFailure('connection_closed'))),
      );
    };

    const { url } = request;
    // From Node 26 on node:http refuses a socket that has unread bytes or a reset waiting when it would send the request
    // (a server that speaks first): the request is not sent, the socket is destroyed with ECONNRESET, here connection_closed.
    // Bytes that come later, or that were read already, are parsed as the answer, as in Node 22.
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
