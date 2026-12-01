// What must hold for all three checkers: one total deadline and the abort signal cover every stage, every socket is destroyed
// before the result is returned, no timer survives, every answer is bounded while it is received.
import { Socket, type Socket as NetSocket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POSTGRES_NOT_A_VERDICT, runPostgres } from '../postgres/index.ts';
import { RABBIT_NOT_A_VERDICT, runRabbit } from '../rabbitmq/index.ts';
import { REDIS_NOT_A_VERDICT, runRedis } from '../redis/index.ts';
import type { Dial } from './index.ts';
import { cstring, int32, PG_STARTED, pgMessage } from './testing/hostile-cases.ts';
import { activeResources, closedPort, rawServer, settled, type RawServer } from './testing/harness.ts';
import { POSTGRES_OPTIONS, RABBIT_OPTIONS, REDIS_OPTIONS } from './testing/options.ts';

interface Outcome {
  readonly ok: boolean;
  readonly latency_ms: number;
  readonly error: { readonly code: string; readonly params: Readonly<Record<string, unknown>> } | null;
}

interface Extra {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly dial?: Dial;
  readonly tls?: boolean;
  readonly host?: string;
}

interface Subject {
  readonly name: string;
  run(port: number, extra?: Extra): Promise<Outcome>;
  // The server behaves until the checker waits for the answer of a request.
  readonly good: (socket: NetSocket) => void;
  // The beginning of an answer that can be continued for ever, and one byte of its continuation.
  readonly opening: Buffer;
  readonly filler: string;
  // Most bytes the checker may take of one answer.
  readonly cap: number;
}

const PASSWORD = 'lifecycle-test-value';
const loopback: Dial = () => Promise.resolve({ ok: true, address: '127.0.0.1' });

function common(extra: Extra): { clock: { now(): number }; dial: Dial; timeoutMs: number; signal?: AbortSignal } {
  return {
    clock: { now: () => Date.now() },
    dial: extra.dial ?? loopback,
    timeoutMs: extra.timeoutMs ?? 5000,
    ...(extra.signal !== undefined ? { signal: extra.signal } : {}),
  };
}

const subjects: readonly Subject[] = [
  {
    name: 'postgres',
    run: (port, extra = {}) =>
      runPostgres(
        { host: extra.host ?? 'db.example', port, db: 'app', user: 'dozor', password: { secret: 'pg' }, ssl: extra.tls ?? false, reject_unauthorized: true },
        { password: PASSWORD },
        { ...POSTGRES_OPTIONS, ...common(extra) },
      ),
    good: (socket) => socket.once('data', () => socket.write(PG_STARTED)),
    // a ParameterStatus of 60 KB
    opening: Buffer.concat([Buffer.from('S'), int32(60_000), cstring('name')]),
    filler: 'x',
    cap: 256 * 1024,
  },
  {
    name: 'redis',
    run: (port, extra = {}) => runRedis({ host: extra.host ?? 'redis.example', port, tls: extra.tls ?? false }, {}, { ...REDIS_OPTIONS, ...common(extra) }),
    good: (socket) => socket.once('data', () => socket.write('+PONG\r\n')),
    opening: Buffer.from('+PO'),
    filler: 'x',
    cap: 1024 * 1024 + 512,
  },
  {
    name: 'rabbitmq',
    run: (port, extra = {}) =>
      runRabbit(
        { mgmt_url: `${extra.tls === true ? 'https' : 'http'}://${extra.host ?? 'mq.example'}:${port}`, auth: { secret: 'mq' }, vhost: '/' },
        { auth: { username: 'monitor', password: PASSWORD } },
        { ...RABBIT_OPTIONS, ...common(extra) },
      ),
    good: (socket) => socket.once('data', () => socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n')),
    opening: Buffer.from('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nffff\r\n'),
    filler: ' ',
    cap: RABBIT_OPTIONS.limits.maxResponseBytes + 128 * 1024,
  },
];

const servers: RawServer[] = [];
async function serve(handle: (socket: NetSocket) => void): Promise<RawServer> {
  const server = await rawServer(handle);
  servers.push(server);
  return server;
}

// Every socket this process connects somewhere, i.e. every client socket of a checker.
let clientSockets: Socket[] = [];
beforeEach(() => {
  clientSockets = [];
  const original: unknown = Reflect.get(Socket.prototype, 'connect');
  if (typeof original !== 'function') throw new Error('net.Socket has no connect');
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: unknown[]): Socket {
    clientSockets.push(this);
    Reflect.apply(original, this, args);
    return this;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function timed(work: Promise<Outcome>): Promise<{ result: Outcome; ms: number }> {
  const before = activeResources()['Timeout'] ?? 0;
  const started = performance.now();
  const result = await work;
  const ms = performance.now() - started;
  // synchronously after the result: nothing gets a chance to finish later
  for (const socket of clientSockets) expect(socket.destroyed).toBe(true);
  expect(activeResources()['Timeout'] ?? 0).toBeLessThanOrEqual(before);
  return { result, ms };
}

describe.each(subjects)('$name: lifecycle', (subject) => {
  const silent = (): void => undefined;

  // Each stage as a server (or policy) that never goes on; the checker must come back by itself.
  const stages: readonly [string, () => Promise<{ port: number; extra: Extra }>][] = [
    ['the network policy ignores its signal', () => Promise.resolve({ port: 1, extra: { dial: () => new Promise(silent) } })],
    ['the server accepts and never speaks', async () => ({ port: (await serve(silent)).port, extra: {} })],
    ['the server never answers the TLS handshake', async () => ({ port: (await serve((socket) => (subject.name === 'postgres' ? socket.once('data', () => socket.write('S')) : socket))).port, extra: { tls: true } })],
    ['the server stops in the middle', async () => ({ port: (await serve(subject.good)).port, extra: {} })],
    ['the server begins an answer and stops', async () => ({ port: (await serve((socket) => socket.once('data', () => socket.write(subject.opening)))).port, extra: {} })],
    [
      'the server drips one byte at a time',
      async () => {
        const server = await serve((socket) => {
          socket.once('data', () => {
            socket.write(subject.opening);
            const drip = setInterval(() => (socket.destroyed ? clearInterval(drip) : socket.write(subject.filler)), 15);
            drip.unref();
            socket.on('close', () => clearInterval(drip));
          });
        });
        return { port: server.port, extra: {} };
      },
    ],
  ];

  describe.each(stages)('when %s', (stage, prepare) => {
    it('returns at the total timeout', async () => {
      const { port, extra } = await prepare();
      const started = performance.now();
      const work = subject.run(port, { ...extra, timeoutMs: 250 });
      const result = await work;
      // the name resolution of the policy is not the target: it has a code of its own
      expect(result.error?.code).toBe(stage.startsWith('the network policy') ? 'dial_timeout' : 'timeout');
      for (const socket of clientSockets) expect(socket.destroyed).toBe(true);
      expect(performance.now() - started).toBeLessThan(1500);
    });

    it('returns at once when aborted', async () => {
      const { port, extra } = await prepare();
      const controller = new AbortController();
      const work = subject.run(port, { ...extra, signal: controller.signal, timeoutMs: 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 80));
      const before = performance.now();
      controller.abort();
      const result = await work;
      expect(result.error?.code).toBe('aborted');
      expect(performance.now() - before).toBeLessThan(300);
      for (const socket of clientSockets) expect(socket.destroyed).toBe(true);
    });
  });

  it('leaves no timer behind after a timeout', async () => {
    const server = await serve(silent);
    const { result, ms } = await timed(subject.run(server.port, { timeoutMs: 200 }));
    expect(result.error?.code).toBe('timeout');
    expect(ms).toBeLessThan(1500);
  });

  it('is aborted between the dial and the connect without leaving a socket', async () => {
    const server = await serve(silent);
    const controller = new AbortController();
    const dial: Dial = () => {
      setImmediate(() => controller.abort());
      return Promise.resolve({ ok: true, address: '127.0.0.1' });
    };
    const { result } = await timed(subject.run(server.port, { dial, signal: controller.signal, timeoutMs: 60_000 }));
    expect(result.error?.code).toBe('aborted');
  });

  it('covers a connect that never finishes (a black hole)', async () => {
    const started: Socket[] = [];
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket): Socket {
      started.push(this);
      return this;
    });
    const before = performance.now();
    expect((await subject.run(1, { timeoutMs: 150 })).error?.code).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect((await subject.run(1, { timeoutMs: 60_000, signal: controller.signal })).error?.code).toBe('aborted');
    expect(performance.now() - before).toBeLessThan(1500);
    expect(started).toHaveLength(2);
    for (const socket of started) expect(socket.destroyed).toBe(true);
  });

  it('a name that does not resolve, or resolves too late, judges the target until the policy can say why', async () => {
    const codeOf = async (dial: Dial, timeoutMs: number): Promise<string> => (await subject.run(1, { dial, timeoutMs })).error?.code ?? 'ok';
    const missing = await codeOf(() => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND name.invalid'), { code: 'ENOTFOUND' })), 5000);
    const late = await codeOf(() => new Promise(silent), 80);
    expect([missing, late]).toEqual(['dial_failed', 'dial_timeout']);
    for (const code of [missing, late]) for (const set of [POSTGRES_NOT_A_VERDICT, REDIS_NOT_A_VERDICT, RABBIT_NOT_A_VERDICT]) expect(new Set<string>(set).has(code), code).toBe(false);
  });

  it('does not start anything when the signal was aborted before', async () => {
    const server = await serve(silent);
    const { result } = await timed(subject.run(server.port, { signal: AbortSignal.abort() }));
    expect(result.error?.code).toBe('aborted');
    expect(server.connections()).toBe(0);
  });

  it('destroys its socket even when the peer keeps its half open', async () => {
    const server = await serve((socket) => socket.once('data', () => socket.write('garbage that is no protocol at all\r\n\r\n')));
    const { result } = await timed(subject.run(server.port));
    // the spy sees the sockets: without it the assertions on them would prove nothing
    expect(clientSockets).toHaveLength(1);
    expect(result.error?.code).toBe('bad_response');
  });

  it('takes only a bounded part of an endless answer', async () => {
    let sent = 0;
    const server = await serve((socket) => {
      const block = Buffer.alloc(64 * 1024, subject.name === 'redis' ? 'x' : ' ');
      const head =
        subject.name === 'redis'
          ? Buffer.from('+')
          : subject.name === 'postgres'
            ? pgMessage('R', int32(0))
            : Buffer.from('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n');
      const unit =
        subject.name === 'redis'
          ? block
          : subject.name === 'postgres'
            ? pgMessage('S', Buffer.concat([cstring('name'), cstring('y'.repeat(30_000))]))
            : Buffer.concat([Buffer.from('10000\r\n'), block, Buffer.from('\r\n')]);
      socket.once('data', () => {
        socket.write(head);
        const pump = (): void => {
          while (!socket.destroyed && sent < 64 * 1024 * 1024) {
            sent += unit.length;
            if (!socket.write(unit)) {
              socket.once('drain', pump);
              return;
            }
          }
        };
        pump();
      });
    });
    const { result, ms } = await timed(subject.run(server.port));
    expect(result.error?.code).toBe('response_too_large');
    expect(ms).toBeLessThan(3000);
    // what the kernel buffered on top of the cap is a few hundred KB, never the 64 MB on offer
    expect(sent).toBeLessThan(subject.cap + 8 * 1024 * 1024);
  });

  it('reports a server that hangs up at once', async () => {
    const server = await serve((socket) => socket.destroy());
    const { result } = await timed(subject.run(server.port));
    expect(result.error?.code).toBe('connect_failed');
    expect(server.connections()).toBe(1);
  });

  it('reports a server that hangs up during the TLS handshake', async () => {
    const server = await serve((socket) => socket.once('data', () => (subject.name === 'postgres' ? socket.once('data', () => socket.destroy()).write('S') : socket.destroy())));
    const { result } = await timed(subject.run(server.port, { tls: true }));
    expect(result.error?.code).toBe('tls_failed');
  });

  it('reports noise instead of a TLS handshake', async () => {
    const noise = Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 37) % 256));
    const server = await serve((socket) =>
      socket.once('data', () => {
        if (subject.name === 'postgres') socket.once('data', () => socket.end(noise)).write('S');
        else socket.end(noise);
      }),
    );
    const { result } = await timed(subject.run(server.port, { tls: true }));
    expect(result.error?.code).toBe('tls_failed');
  });

  it('reports a refused port', async () => {
    const { result } = await timed(subject.run(await closedPort()));
    expect(result.error?.code).toBe('connect_refused');
  });

  it('connects once, to the approved address, whatever the name of the config is', async () => {
    const server = await serve((socket) => socket.destroy());
    const seen: string[] = [];
    const dial: Dial = (target) => {
      seen.push(`${target.host}:${target.port}`);
      return Promise.resolve({ ok: true, address: '127.0.0.1' });
    };
    await subject.run(server.port, { dial, host: 'name.invalid' });
    expect(seen).toEqual([`name.invalid:${server.port}`]);
    expect(server.connections()).toBe(1);
    // an IP literal in the config is dialled through the policy as well
    await subject.run(server.port, { dial, host: '192.0.2.7' });
    expect(seen[1]).toBe(`192.0.2.7:${server.port}`);
    expect(server.connections()).toBe(2);
  });

  it('gives the policy the host without the root dot', async () => {
    const server = await serve((socket) => socket.destroy());
    const seen: string[] = [];
    const dial: Dial = (target) => {
      seen.push(target.host);
      return Promise.resolve({ ok: true, address: '127.0.0.1' });
    };
    await subject.run(server.port, { dial, host: 'name.invalid.' });
    await subject.run(server.port, { dial, host: 'name.invalid' });
    expect(seen).toEqual(['name.invalid', 'name.invalid']);
  });

  describe('the network policy', () => {
    it.each(['', 'localhost', '127.0.0.1:80', 'db.example', '/tmp/socket', ' 127.0.0.1', '0x7f.1', '127.1'])('%j is not an address and gets no connection', async (address) => {
      const server = await serve(silent);
      const { result } = await timed(subject.run(server.port, { dial: () => Promise.resolve({ ok: true, address }) }));
      expect(result.error).toEqual({ code: 'address_invalid', params: {} });
      expect(clientSockets).toHaveLength(0);
    });

    it('denies, throws or rejects without a connection and without its text', async () => {
      const server = await serve(silent);
      expect((await subject.run(server.port, { dial: () => Promise.resolve({ ok: false }) })).error?.code).toBe('network_denied');
      const rejecting = await subject.run(server.port, { dial: () => Promise.reject(new Error('resolver exploded')) });
      const throwing = await subject.run(server.port, {
        dial: () => {
          throw new Error('resolver exploded');
        },
      });
      for (const result of [rejecting, throwing]) {
        expect(result.error).toEqual({ code: 'dial_failed', params: {} });
        expect(JSON.stringify(result)).not.toContain('exploded');
      }
      expect(clientSockets).toHaveLength(0);
    });

    it('a policy that answers after the deadline changes nothing', async () => {
      const server = await serve(silent);
      let late: (() => void) | undefined;
      const dial: Dial = () =>
        new Promise((resolve) => {
          late = () => resolve({ ok: true, address: '127.0.0.1' });
        });
      const result = await subject.run(server.port, { dial, timeoutMs: 60 });
      expect(result.error?.code).toBe('dial_timeout');
      late?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(clientSockets).toHaveLength(0);
    });
  });

  it('rejects a timeout that is not a whole number of milliseconds in 1..600000', async () => {
    for (const timeoutMs of [Number.NaN, 0, -1, 0.5, 1500.5, 600_001, Number.POSITIVE_INFINITY]) {
      expect((await subject.run(1, { timeoutMs })).error?.code, String(timeoutMs)).toBe('timeout_invalid');
    }
  });

  it('never holds the password, the address or the text of the server in a result', async () => {
    const text = `${PASSWORD} secret-server-text`;
    const replies = [Buffer.from(`-ERR ${text}\r\n`), pgMessage('E', Buffer.concat([cstring('SFATAL'), cstring('C28P01'), cstring(`M${text}`), Buffer.from([0])])), Buffer.from(`HTTP/1.1 401 ${text}\r\ncontent-length: 5\r\n\r\nabcde`), Buffer.from(text)];
    for (const reply of replies) {
      const server = await serve((socket) => socket.once('data', () => socket.end(reply)));
      const { result } = await timed(subject.run(server.port, { host: 'name.invalid' }));
      const serialised = JSON.stringify(result);
      expect(result.ok).toBe(false);
      for (const forbidden of [PASSWORD, 'secret-server-text', Buffer.from(PASSWORD).toString('base64'), '127.0.0.1', 'name.invalid']) expect(serialised).not.toContain(forbidden);
    }
  });

  it('closes its side: the server sees the connection end', async () => {
    const server = await serve((socket) => {
      socket.on('end', () => socket.end());
    });
    await subject.run(server.port, { timeoutMs: 100 });
    await settled(() => server.open() === 0);
    expect(server.open()).toBe(0);
  });
});
