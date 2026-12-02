// Test-only SMTP server on loopback inside the test process. It records the raw bytes of what the client sent, so the tests
// check the message as the server received it and not what the library was given.
import net from 'node:net';
import tls from 'node:tls';
import type { TlsMaterial } from './tls-material.ts';

/** A reply is a line (without CRLF), or an action: `close` drops the connection, `silence` sends nothing. */
export type Reply = string;

export interface FakeSmtpOptions {
  /** TLS from the first byte. */
  readonly implicitTls?: TlsMaterial;
  /** STARTTLS is advertised and works with this certificate. */
  readonly startTls?: TlsMaterial;
  /** STARTTLS is advertised but the server answers the command with this text and stays plain. */
  readonly startTlsRefusal?: string;
  /** Advertise AUTH PLAIN. */
  readonly auth?: { readonly user: string; readonly pass: string };
  readonly greeting?: Reply;
  readonly mailFrom?: Reply;
  readonly rcptTo?: Reply;
  readonly data?: Reply;
  /** The reply after the body (the final dot). */
  readonly final?: Reply;
  readonly advertisedSize?: number;
  /** Takes over the raw socket instead of speaking SMTP (hostile servers). */
  readonly raw?: (socket: net.Socket) => void;
}

export interface Received {
  /** The message as sent between DATA and the final dot, dot-unstuffed. */
  readonly raw: string;
  readonly secure: boolean;
}

export interface FakeSmtp {
  readonly port: number;
  /** Command lines in order; the credentials of AUTH are replaced by `AUTH PLAIN <redacted>`. */
  readonly commands: string[];
  readonly messages: Received[];
  readonly connections: () => number;
  readonly open: () => number;
  /** Resolves when the server holds no open connection (also right away when it has none). */
  readonly idle: () => Promise<void>;
  /** Credentials were seen on a connection that was not encrypted. */
  readonly authOverPlain: () => boolean;
  readonly authAttempts: () => number;
  readonly bytesReceived: () => number;
  readonly close: () => Promise<void>;
}

function reply(socket: net.Socket, value: Reply | undefined, fallback: string): boolean {
  const chosen = value ?? fallback;
  if (chosen === 'silence') return true;
  if (chosen === 'close') {
    socket.destroy();
    return false;
  }
  socket.write(`${chosen}\r\n`);
  return true;
}

export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const commands: string[] = [];
  const messages: Received[] = [];
  const sockets = new Set<net.Socket>();
  const waiters: Array<() => void> = [];
  const drop = (s: net.Socket): void => {
    sockets.delete(s);
    if (sockets.size === 0) for (const wake of waiters.splice(0)) wake();
  };
  let connections = 0;
  let plainAuth = false;
  let authAttempts = 0;
  let received = 0;

  const session = (initial: net.Socket, secureAlready: boolean): void => {
    let socket = initial;
    let secure = secureAlready;
    let buffer = '';
    let inData = false;
    let body = '';
    sockets.add(socket);
    const track = (s: net.Socket): void => {
      sockets.add(s);
      s.on('close', () => drop(s));
      s.on('error', () => undefined);
    };
    track(socket);

    const onLine = (line: string): void => {
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        commands.push(line);
        const lines = ['250-fake.test', '250-8BITMIME'];
        if (options.advertisedSize !== undefined) lines.push(`250-SIZE ${options.advertisedSize}`);
        if ((options.startTls !== undefined || options.startTlsRefusal !== undefined) && !secure) lines.push('250-STARTTLS');
        if (options.auth !== undefined) lines.push('250-AUTH PLAIN');
        lines.push('250 OK');
        socket.write(lines.join('\r\n') + '\r\n');
      } else if (upper === 'STARTTLS') {
        commands.push(line);
        if (options.startTlsRefusal !== undefined) {
          socket.write(`${options.startTlsRefusal}\r\n`);
        } else if (options.startTls !== undefined) {
          socket.write('220 ready\r\n');
          const plain = socket;
          plain.removeAllListeners('data');
          const wrapped = new tls.TLSSocket(plain, { isServer: true, key: options.startTls.key, cert: options.startTls.cert });
          track(wrapped);
          socket = wrapped;
          secure = true;
          wrapped.on('data', (chunk: Buffer) => feed(chunk));
        }
      } else if (upper.startsWith('AUTH')) {
        authAttempts++;
        if (!secure) plainAuth = true;
        commands.push('AUTH PLAIN <redacted>');
        const encoded = line.split(' ')[2] ?? '';
        const [, user, pass] = Buffer.from(encoded, 'base64').toString('utf8').split('\u0000');
        if (options.auth !== undefined && user === options.auth.user && pass === options.auth.pass) socket.write('235 2.7.0 ok\r\n');
        else socket.write('535 5.7.8 bad credentials\r\n');
      } else if (upper.startsWith('MAIL FROM')) {
        commands.push(line);
        reply(socket, options.mailFrom, '250 ok');
      } else if (upper.startsWith('RCPT TO')) {
        commands.push(line);
        reply(socket, options.rcptTo, '250 ok');
      } else if (upper === 'DATA') {
        commands.push(line);
        if (reply(socket, options.data, '354 go on') && (options.data === undefined || options.data.startsWith('354'))) inData = true;
      } else if (upper === 'QUIT') {
        commands.push(line);
        socket.end('221 bye\r\n');
      } else if (upper === 'RSET' || upper === 'NOOP') {
        commands.push(line);
        socket.write('250 ok\r\n');
      } else {
        commands.push(line);
        socket.write('500 unknown\r\n');
      }
    };

    const feed = (chunk: Buffer): void => {
      received += chunk.length;
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          body += buffer;
          buffer = '';
          const end = body.indexOf('\r\n.\r\n');
          if (end === -1) return;
          const text = body.slice(0, end + 2);
          buffer = body.slice(end + 5);
          body = '';
          inData = false;
          const raw = text
            .split('\r\n')
            .map((l) => (l.startsWith('..') ? l.slice(1) : l))
            .join('\r\n');
          messages.push({ raw: Buffer.from(raw, 'latin1').toString('utf8'), secure });
          reply(socket, options.final, '250 2.0.0 queued');
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        onLine(line);
        if (socket.destroyed) return;
      }
    };

    socket.on('data', (chunk: Buffer) => feed(chunk));
    reply(socket, options.greeting, '220 fake.test ESMTP');
  };

  const onConnection = (socket: net.Socket, secure: boolean): void => {
    connections++;
    if (options.raw !== undefined) {
      sockets.add(socket);
      socket.on('close', () => drop(socket));
      socket.on('error', () => undefined);
      socket.resume();
      options.raw(socket);
      return;
    }
    session(socket, secure);
  };

  const server: net.Server =
    options.implicitTls !== undefined
      ? tls.createServer({ key: options.implicitTls.key, cert: options.implicitTls.cert }, (s) => onConnection(s, true))
      : net.createServer((s) => onConnection(s, false));
  if (options.implicitTls !== undefined) server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');

  return {
    port: address.port,
    commands,
    messages,
    connections: () => connections,
    open: () => sockets.size,
    idle: () => (sockets.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve))),
    authOverPlain: () => plainAuth,
    authAttempts: () => authAttempts,
    bytesReceived: () => received,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
