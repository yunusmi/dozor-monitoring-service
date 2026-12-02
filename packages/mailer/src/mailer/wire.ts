// The connection of one SMTP dialogue: the sockets, the byte budget, the reply parser and the timers.
//
// Why not the SMTP client of nodemailer: it queues every line it receives, works the queue off one `setImmediate` per line (also
// after it was closed) and gives each queued answer to the next command, whether that command was sent yet or not. A cap on the
// bytes bounds the first, nothing from outside can repair the last: an answer that came early is not told apart from a real one,
// so a refused mail is reported as sent and an accepted one as refused. Here the dialogue is strictly lock-step: one command, one
// reply, and a byte that nobody asked for ends it.
import net from 'node:net';
import tls from 'node:tls';
import { constants } from 'node:crypto';
import type { MailerErrorCode, Scope } from './errors.ts';

export interface Failure {
  readonly code: MailerErrorCode;
  /** What the failure means when no byte of the body was sent. */
  readonly outcome: 'temporary' | 'permanent';
  readonly scope?: Scope;
  readonly smtpStatus?: number;
  /** The server's own refusal of the complete message: the outcome stands although the body was sent. */
  readonly definite?: true;
}

/** Internal carrier of a failure. It never leaves the package and holds no text of the server. */
export class DialogueError extends Error {
  readonly failure: Failure;

  constructor(failure: Failure) {
    super(failure.code);
    this.failure = failure;
  }
}

const TIMED_OUT: Failure = { code: 'timeout', outcome: 'temporary' };
const DISCONNECTED: Failure = { code: 'connection_failed', outcome: 'temporary' };
const VIOLATION: Failure = { code: 'protocol_error', outcome: 'temporary' };

export interface Reply {
  readonly status: number;
  /** The text of each line without the status. */
  readonly lines: readonly string[];
}

const REPLY_LINE = /^([2-5][0-9]{2})(?:([ -])([^\r\0]*))?$/;

/**
 * Reads one reply at a time. The work per byte is constant however the bytes are cut into chunks (a chunk is scanned once, the
 * unfinished line only grows). `invalid` for anything that is not exactly one reply: a blank line, a line without a status, a
 * status that changes inside a reply, or a single byte after its end.
 */
export class ReplyParser {
  #line = '';
  #lines: string[] = [];
  #status = '';

  push(chunk: Buffer): Reply | 'partial' | 'invalid' {
    const text = chunk.toString('latin1');
    let from = 0;
    for (;;) {
      const end = text.indexOf('\n', from);
      if (end === -1) {
        this.#line += text.slice(from);
        return 'partial';
      }
      const line = this.#line + text.slice(from, end);
      this.#line = '';
      from = end + 1;
      const match = REPLY_LINE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
      const status = match?.[1];
      if (match === null || status === undefined || (this.#status !== '' && this.#status !== status)) return 'invalid';
      this.#status = status;
      this.#lines.push(match[3] ?? '');
      if (match[2] === '-') continue;
      if (from !== text.length) return 'invalid';
      const reply: Reply = { status: Number(status), lines: this.#lines };
      this.#lines = [];
      this.#status = '';
      return reply;
    }
  }
}

const TLS_ERROR = /^(?:ERR_TLS_|ERR_SSL_|ERR_OSSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH|EPROTO$)/;

function errorCode(error: unknown): string {
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' ? code : '';
}

const WRITE_CHUNK = 64 * 1024;
/**
 * What TLS may add on the wire to the capped bytes: the handshake, and the records around the text. A server that puts every byte
 * into a record of its own (22 more bytes and one event each) or keeps sending session tickets trips it.
 */
const TLS_OVERHEAD_FACTOR = 4;
const TLS_HANDSHAKE_BYTES = 256 * 1024;

export interface TlsOptions {
  readonly host: string;
  readonly ca?: string;
}

/** One dialogue on one TCP connection. Every wait goes through `fail`: a deadline, an abort or a broken rule ends it at once. */
export class Wire {
  readonly #maxBytes: number;
  readonly #closed: Array<Promise<void>> = [];
  #raw: net.Socket | undefined;
  #top: net.Socket | undefined;
  #secure = false;
  #received = 0;
  #listening = false;
  #violated = false;
  #closing = false;
  #failure: Failure | undefined;
  readonly #parser = new ReplyParser();
  #reply: ((reply: Reply) => void) | undefined;
  #abandon: ((failure: Failure) => void) | undefined;
  #idleTimer: NodeJS.Timeout | undefined;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  get secure(): boolean {
    return this.#secure;
  }

  /** The server sent something out of turn or unreadable, or more than it may send. */
  get violated(): boolean {
    return this.#violated;
  }

  /** Ends the dialogue: the sockets are destroyed and the running wait, as any later one, rejects. The first reason wins. */
  readonly fail = (failure: Failure): void => {
    if (this.#failure !== undefined || this.#closing) return;
    this.#failure = failure;
    this.#destroy();
    this.#abandon?.(failure);
  };

  /** The only way to wait for anything. An answer that comes after the dialogue ended, or twice, is dropped. */
  wait<T>(timeoutMs: number, start: (done: (value: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#failure !== undefined) {
        reject(new DialogueError(this.#failure));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => this.fail(TIMED_OUT), timeoutMs);
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        this.#abandon = undefined;
        this.#idleTimer = undefined;
        this.#reply = undefined;
        return true;
      };
      this.#abandon = (failure) => {
        if (settle()) reject(new DialogueError(failure));
      };
      this.#idleTimer = timer;
      try {
        start((value) => {
          if (settle()) resolve(value);
        });
      } catch {
        this.fail({ code: 'internal_error', outcome: 'temporary' });
      }
    });
  }

  connect(address: string, port: number, timeoutMs: number): Promise<void> {
    return this.wait<void>(timeoutMs, (done) => {
      const socket = this.#adopt(() => net.connect({ host: address, port }));
      if (socket === undefined) return;
      this.#raw = socket;
      socket.setNoDelay(true);
      socket.once('connect', () => done());
    });
  }

  /** Starts TLS on the connection. The certificate is always checked, against the configured name and not the address. */
  startTls(options: TlsOptions, timeoutMs: number): Promise<void> {
    const raw = this.#raw;
    return this.wait<void>(timeoutMs, (done) => {
      if (raw === undefined) throw new Error('no connection');
      // From here on the TLS socket reports for both: an end of the TCP socket would hide the reason the handshake failed.
      raw.removeListener('data', this.#onData);
      raw.removeListener('end', this.#onEnd);
      raw.removeListener('close', this.#onEnd);
      raw.removeListener('error', this.#onError);
      raw.on('error', () => undefined);
      this.#listening = false;
      const socket = this.#adopt(() =>
        tls.connect({
          socket: raw,
          host: options.host,
          ...(net.isIP(options.host) === 0 ? { servername: options.host } : {}),
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          secureOptions: constants.SSL_OP_NO_RENEGOTIATION,
          ...(options.ca === undefined ? {} : { ca: [...tls.rootCertificates, options.ca] }),
        }),
      );
      if (socket === undefined) return;
      socket.on('session', () => this.#checkWireBytes());
      socket.once('secureConnect', () => {
        if (!socket.authorized) return this.fail({ code: 'tls_failed', outcome: 'permanent' });
        this.#secure = true;
        done();
      });
    });
  }

  /** Waits for one reply. `idle`: the time starts again with every byte that comes. */
  reply(timeoutMs: number, idle = true): Promise<Reply> {
    return this.wait<Reply>(timeoutMs, (done) => this.#expect(done, idle));
  }

  command(line: string, timeoutMs: number): Promise<Reply> {
    return this.wait<Reply>(timeoutMs, (done) => {
      // The inputs are checked long before; a line that is not exactly one command must not leave even if a check is lost.
      if (!/^[\x20-\x7e]+$/.test(line)) throw new Error('not one command line');
      this.#expect(done, true);
      this.#top?.write(`${line}\r\n`, 'latin1');
    });
  }

  /** Resolves when the last byte has left the process. A byte of the server before that is out of turn. */
  async write(body: Buffer, timeoutMs: number): Promise<void> {
    for (let from = 0; from < body.length; from += WRITE_CHUNK) {
      await this.wait<void>(timeoutMs, (done) => {
        this.#top?.write(body.subarray(from, from + WRITE_CHUNK), (error) => {
          if (error === undefined || error === null) done();
          else this.fail(DISCONNECTED);
        });
      });
    }
  }

  /** Destroys what is open and resolves when the sockets have really closed. */
  async close(): Promise<void> {
    this.#closing = true;
    this.#destroy();
    await Promise.all(this.#closed);
  }

  #destroy(): void {
    this.#top?.destroy();
    this.#raw?.destroy();
  }

  #expect(done: (reply: Reply) => void, idle: boolean): void {
    this.#reply = done;
    if (!idle) this.#idleTimer = undefined;
    if (this.#listening) return;
    // From the first reply on every byte is either part of the awaited reply or a broken rule.
    this.#listening = true;
    this.#top?.on('data', this.#onData);
  }

  /** Opens a socket and follows its end. undefined when it could not even be opened (the dialogue has failed then). */
  #adopt<S extends net.Socket>(open: () => S): S | undefined {
    let socket: S;
    try {
      socket = open();
    } catch (error) {
      this.#onError(error);
      return undefined;
    }
    this.#top = socket;
    this.#closed.push(new Promise((resolve) => socket.once('close', () => resolve())));
    socket.on('error', this.#onError);
    socket.on('end', this.#onEnd);
    socket.on('close', this.#onEnd);
    return socket;
  }

  readonly #onError = (error: unknown): void => {
    if (TLS_ERROR.test(errorCode(error))) this.fail({ code: 'tls_failed', outcome: this.#secure ? 'temporary' : 'permanent' });
    else this.fail(DISCONNECTED);
  };

  readonly #onEnd = (): void => this.fail(DISCONNECTED);

  #violation(): void {
    this.#violated = true;
    this.fail(VIOLATION);
  }

  #checkWireBytes(): void {
    if ((this.#raw?.bytesRead ?? 0) > TLS_HANDSHAKE_BYTES + this.#maxBytes * TLS_OVERHEAD_FACTOR) this.#violation();
  }

  readonly #onData = (chunk: Buffer): void => {
    if (this.#failure !== undefined || this.#closing) return;
    this.#received += chunk.length;
    const give = this.#reply;
    if (this.#received > this.#maxBytes || give === undefined) return this.#violation();
    this.#checkWireBytes();
    this.#idleTimer?.refresh();
    const parsed = this.#parser.push(chunk);
    if (parsed === 'invalid') this.#violation();
    else if (parsed !== 'partial') give(parsed);
  };
}
