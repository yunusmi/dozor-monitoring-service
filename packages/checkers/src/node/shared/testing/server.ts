// Test code only: loopback servers that speak raw bytes, and a view of the client sockets of this process.
import net from 'node:net';
import tls from 'node:tls';
import type { ApproveAddress, Target } from '../scope.ts';
import type { TestCertificate } from './x509.ts';

export interface TestServer {
  readonly port: number;
  readonly connections: () => number;
  /** Connections that are open now. */
  readonly open: () => number;
  close(): Promise<void>;
}

export async function listen(onConnection: (socket: net.Socket) => void, certificate?: TestCertificate): Promise<TestServer> {
  const open = new Set<net.Socket>();
  let connections = 0;
  const accept = (socket: net.Socket): void => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    connections += 1;
    onConnection(socket);
  };
  const server =
    certificate === undefined
      ? net.createServer({ allowHalfOpen: true }, accept)
      : tls.createServer({ key: certificate.key, cert: certificate.cert }, accept);
  server.on('tlsClientError', () => undefined);
  // Also sockets whose TLS handshake never ends.
  const raw = new Set<net.Socket>();
  server.on('connection', (socket: net.Socket) => {
    raw.add(socket);
    socket.on('close', () => raw.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    connections: () => connections,
    open: () => open.size,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of [...open, ...raw]) socket.destroy();
      }),
  };
}

/** Calls `answer` with the head of every request that arrived completely. */
export function onRequest(socket: net.Socket, answer: (head: string) => void): void {
  let received = '';
  socket.on('data', (chunk: Buffer) => {
    received += chunk.toString('latin1');
    for (let end = received.indexOf('\r\n\r\n'); end >= 0; end = received.indexOf('\r\n\r\n')) {
      const head = received.slice(0, end);
      received = received.slice(end + 4);
      answer(head);
    }
  });
}

export function http(status: number, body: string | Buffer, headers: Readonly<Record<string, string>> = {}): Buffer {
  const bytes = Buffer.from(body);
  const lines = Object.entries({ 'Content-Length': String(bytes.length), ...headers }).map(([k, v]) => `${k}: ${v}\r\n`);
  return Buffer.concat([Buffer.from(`HTTP/1.1 ${status} X\r\n${lines.join('')}\r\n`, 'latin1'), bytes]);
}

export interface Approval {
  readonly approve: ApproveAddress;
  readonly asked: Target[];
}

/** Sends every name to loopback and remembers what was asked. */
export function loopback(): Approval {
  const asked: Target[] = [];
  return {
    asked,
    approve: (target) => {
      asked.push(target);
      return Promise.resolve('127.0.0.1');
    },
  };
}

/** Client sockets opened by this process while `work` runs. */
export async function clientSockets<T>(work: () => Promise<T>): Promise<{ readonly result: T; readonly sockets: readonly net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const stop = watchConnects((socket) => sockets.push(socket));
  try {
    return { result: await work(), sockets };
  } finally {
    stop();
  }
}

/** Every socket that connects from here on, TLS included (the diagnostics channel of node leaves TLS out). */
export function watchConnects(seen: (socket: net.Socket) => void): () => void {
  const original = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'connect');
  const connect: unknown = original?.value;
  if (original === undefined || typeof connect !== 'function') throw new Error('net.Socket.prototype.connect');
  Object.defineProperty(net.Socket.prototype, 'connect', {
    ...original,
    value(this: net.Socket, ...args: unknown[]): unknown {
      seen(this);
      return Reflect.apply(connect, this, args);
    },
  });
  return () => void Object.defineProperty(net.Socket.prototype, 'connect', original);
}

/** Pending timers of this process. */
export const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

/** A small seeded generator (mulberry32), so that a failing case can be repeated. */
export function random(seed: number): (below: number) => number {
  let a = seed >>> 0;
  return (below) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** A copy of `bytes` with some bytes changed, removed, inserted or cut off. */
export function corrupt(bytes: Buffer, pick: (below: number) => number): Buffer {
  let result = Buffer.from(bytes);
  const edits = 1 + pick(4);
  for (let i = 0; i < edits && result.length > 0; i += 1) {
    const at = pick(result.length);
    const kind = pick(5);
    if (kind === 0) result[at] = pick(256);
    else if (kind === 1) result[at] = [0x00, 0x7f, 0x80, 0xff, 0x0a][pick(5)] ?? 0;
    else if (kind === 2) result = Buffer.concat([result.subarray(0, at), result.subarray(Math.min(result.length, at + 1 + pick(8)))]);
    else if (kind === 3) result = Buffer.concat([result.subarray(0, at), Buffer.alloc(1 + pick(8), pick(256)), result.subarray(at)]);
    else result = result.subarray(0, at);
  }
  return result;
}
