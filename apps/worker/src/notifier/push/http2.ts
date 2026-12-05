// The HTTP/2 transport of APNs (node:http2, no dependency). One session per origin, reused by every request and opened again after a
// GOAWAY, an error or a close. The origin is one of the two fixed origins of Apple (apns.ts APNS_ORIGINS); tests pass a local one.
import { connect, type ClientHttp2Session, constants, type IncomingHttpHeaders } from 'node:http2';
import type { ApnsTransport } from './apns.ts';
import { type HttpAnswer, MAX_ANSWER_BYTES } from './provider.ts';

const { HTTP2_HEADER_METHOD, HTTP2_HEADER_PATH, HTTP2_HEADER_STATUS, NGHTTP2_CANCEL } = constants;

function flat(headers: IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return out;
}

export class Http2Transport implements ApnsTransport {
  readonly #origin: string;
  #session: ClientHttp2Session | null = null;
  #closed = false;
  /** Requests in flight: the session keeps the process alive only while there are some. */
  #inFlight = 0;

  constructor(origin: string) {
    this.#origin = origin;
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
    // Requests keep the session alive; an idle one does not keep the process from ending.
    session.unref();
    this.#session = session;
    return session;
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
      this.#inFlight += 1;
      if (this.#inFlight === 1) session.ref();
      const request = session.request({ [HTTP2_HEADER_METHOD]: 'POST', [HTTP2_HEADER_PATH]: path, ...headers });
      let status = 0;
      let answerHeaders: Record<string, string | undefined> = {};
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (outcome: { answer: HttpAnswer } | { error: Error }): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        this.#inFlight -= 1;
        if (this.#inFlight === 0 && !session.destroyed) session.unref();
        if ('answer' in outcome) resolve(outcome.answer);
        else reject(outcome.error);
      };
      const onAbort = (): void => {
        request.close(NGHTTP2_CANCEL);
        finish({ error: new Error('aborted') });
      };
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
