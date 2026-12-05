// The HTTP/2 transport of APNs (node:http2, no dependency). One session per origin, reused by every request and opened again after a
// GOAWAY, an error or a close. The origin is one of the two fixed origins of Apple (apns.ts APNS_ORIGINS); tests pass a local one.
//
// A session can die silently: a NAT or a load balancer drops the flow, TCP stays half-open and no error ever comes. Two bounds:
//   - every request has its own time limit (`timeoutMs`). When THAT limit ends a request (not the abort of the caller), the session is
//     taken for dead: it is destroyed and forgotten, and the next request opens a new one;
//   - a session without any traffic for `idleMs` is closed (it is opened again on the next request).
// The session keeps the process alive only while it has requests in flight (counted per session).
import { connect, type ClientHttp2Session, type ClientHttp2Stream, constants, type IncomingHttpHeaders } from 'node:http2';
import type { ApnsTransport } from './apns.ts';
import { type HttpAnswer, MAX_ANSWER_BYTES, PUSH_REQUEST_TIMEOUT_MS } from './provider.ts';

const { HTTP2_HEADER_METHOD, HTTP2_HEADER_PATH, HTTP2_HEADER_STATUS, NGHTTP2_CANCEL } = constants;

/** A session without traffic for this long is closed. */
export const APNS_IDLE_MS = 10 * 60_000;

function flat(headers: IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return out;
}

export interface Http2TransportOptions {
  /** Time limit of one request (connection, answer). Default PUSH_REQUEST_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** A session without traffic is closed after this. Default APNS_IDLE_MS. */
  readonly idleMs?: number;
}

export class Http2Transport implements ApnsTransport {
  readonly #origin: string;
  readonly #timeoutMs: number;
  readonly #idleMs: number;
  #session: ClientHttp2Session | null = null;
  #closed = false;
  /** Requests in flight per session: a session is ref'd while it has some. */
  readonly #inFlight = new WeakMap<ClientHttp2Session, number>();

  constructor(origin: string, options: Http2TransportOptions = {}) {
    this.#origin = origin;
    this.#timeoutMs = options.timeoutMs ?? PUSH_REQUEST_TIMEOUT_MS;
    this.#idleMs = options.idleMs ?? APNS_IDLE_MS;
  }

  #connect(): ClientHttp2Session {
    const held = this.#session;
    if (held !== null && !held.closed && !held.destroyed) return held;
    const session = connect(this.#origin);
    const drop = (): void => {
      if (this.#session === session) this.#session = null;
    };
    session.on('goaway', drop);
    session.on('close', drop);
    // An error ends the session; the request that sees it fails on its own and is retried by the outbox.
    session.on('error', drop);
    session.setTimeout(this.#idleMs, () => {
      drop();
      session.close();
    });
    // Requests keep the session alive; an idle one does not keep the process from ending.
    session.unref();
    this.#session = session;
    return session;
  }

  /** A session that let a request run into its time limit is taken for dead (half-open TCP): destroyed and forgotten. */
  #discard(session: ClientHttp2Session): void {
    if (this.#session === session) this.#session = null;
    if (!session.destroyed) session.destroy();
  }

  #enter(session: ClientHttp2Session): void {
    const count = (this.#inFlight.get(session) ?? 0) + 1;
    this.#inFlight.set(session, count);
    if (count === 1 && !session.destroyed) session.ref();
  }

  #leave(session: ClientHttp2Session): void {
    const count = Math.max(0, (this.#inFlight.get(session) ?? 1) - 1);
    this.#inFlight.set(session, count);
    if (count === 0 && !session.destroyed) session.unref();
  }

  post(path: string, headers: Readonly<Record<string, string>>, body: string, signal: AbortSignal): Promise<HttpAnswer> {
    if (this.#closed) return Promise.reject(new Error('transport closed'));
    return new Promise<HttpAnswer>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      let session: ClientHttp2Session;
      try {
        session = this.#connect();
      } catch (error) {
        reject(error instanceof Error ? error : new Error('connect failed'));
        return;
      }
      this.#enter(session);
      let request: ClientHttp2Stream;
      try {
        request = session.request({ [HTTP2_HEADER_METHOD]: 'POST', [HTTP2_HEADER_PATH]: path, ...headers });
      } catch (error) {
        // a session destroyed meanwhile, or headers it refuses: the count stays right, the next request opens a new session
        this.#leave(session);
        this.#discard(session);
        reject(error instanceof Error ? error : new Error('request failed'));
        return;
      }
      let status = 0;
      let answerHeaders: Record<string, string | undefined> = {};
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (outcome: { answer: HttpAnswer } | { error: Error }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.#leave(session);
        if ('answer' in outcome) resolve(outcome.answer);
        else reject(outcome.error);
      };
      const onAbort = (): void => {
        // the caller gave up: only this request ends, the session stays
        request.close(NGHTTP2_CANCEL);
        finish({ error: new Error('aborted') });
      };
      const timer = setTimeout(() => {
        request.close(NGHTTP2_CANCEL);
        finish({ error: new Error('timed out') });
        this.#discard(session);
      }, this.#timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      request.on('response', (received) => {
        status = Number(received[HTTP2_HEADER_STATUS] ?? 0);
        answerHeaders = flat(received);
      });
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_ANSWER_BYTES) chunks.push(chunk);
      });
      request.on('end', () => finish({ answer: { status, headers: answerHeaders, body: Buffer.concat(chunks).toString('utf8') } }));
      request.on('error', (error: Error) => finish({ error }));
      request.on('close', () => finish({ error: new Error('stream closed') }));
      request.end(body);
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    const session = this.#session;
    this.#session = null;
    if (session === null || session.closed || session.destroyed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        session.destroy();
        resolve();
      }, 5_000);
      session.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
