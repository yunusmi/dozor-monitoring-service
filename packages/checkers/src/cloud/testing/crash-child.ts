// Run as a process of its own by crash.test.ts: an exception inside a socket event cannot be caught by the checker,
// it ends the process. Prints one JSON line per case and "done"; every other end is a failure of the test.
import { randomBytes } from 'node:crypto';
import { type Socket, connect, createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { nodeDialer } from '../dialer.ts';
import { type HttpCheckOptions, runHttpCheck } from '../http.ts';
import { createNetworkPolicy } from '../policy.ts';
import { makePki } from './certs.ts';
import { HTTP_OPTIONS, LOCAL, listen, makeEnv, stopServers } from './fakes.ts';

const pki = makePki(Date.now());
const leaf = pki.issue({ dns: [], ips: [[127, 0, 0, 1]] });
const env = makeEnv({ policy: createNetworkPolicy(LOCAL), dialer: nodeDialer, trust: { kind: 'custom', ca: [pki.root.cert] } });

const encoders = { identity: (b: Buffer): Buffer => b, gzip: gzipSync, br: brotliCompressSync } as const;
const ENCODINGS = ['identity', 'gzip', 'br'] as const;

interface Case {
  readonly encoding: (typeof ENCODINGS)[number];
  readonly size: number;
  readonly framing: 'length' | 'close';
  // rst: at once behind the body; late-rst: when the body has surely been read
  readonly end: 'fin' | 'rst' | 'late-rst';
  readonly limit: number;
  readonly tls: boolean;
  // the event loop is kept busy, so the peer ends the connection while data is still unread
  readonly busy: boolean;
}

const cases: Case[] = [];
for (const tls of [false, true])
  for (const limit of [65_536, 131_072, 8 * 1024 * 1024])
    for (const encoding of ENCODINGS)
      for (const size of [40_000, 131_072, 140_000])
        for (const framing of ['length', 'close'] as const)
          for (const end of ['fin', 'rst'] as const) cases.push({ encoding, size, framing, end, limit, tls, busy: size === 140_000 });
for (const encoding of ENCODINGS)
  for (const framing of ['length', 'close'] as const) cases.push({ encoding, size: 140_000, framing, end: 'late-rst', limit: 8 * 1024 * 1024, tls: false, busy: false });

async function run(c: Case): Promise<void> {
  const body = encoders[c.encoding](randomBytes(c.size));
  const length = c.framing === 'length' ? `Content-Length: ${body.length}\r\n` : '';
  const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${c.encoding}\r\n${length}\r\n`;
  // the plain side of the connection: a TLS socket cannot be reset
  let outer: Socket | null = null;
  const answer = (socket: Socket): void => {
    socket.on('error', () => undefined);
    socket.once('data', () => {
      const all = Buffer.concat([Buffer.from(head), body]);
      if (c.end === 'fin') socket.end(all);
      else socket.write(all, () => setTimeout(() => (outer ?? socket).resetAndDestroy(), c.end === 'rst' ? 0 : 300));
    });
  };
  const server = c.tls ? createTlsServer({ cert: leaf.cert, key: leaf.key }, answer) : createServer(answer);
  server.on('tlsClientError', () => undefined);
  const inner = await listen(server);
  const relay = createServer((socket) => {
    outer = socket.on('error', () => undefined);
    const back = connect(inner, '127.0.0.1').on('error', () => undefined);
    socket.pipe(back).pipe(socket);
  });
  const port = c.tls ? await listen(relay) : inner;
  const block = (): void => {
    const until = performance.now() + 4;
    while (performance.now() < until);
  };
  const timer = c.busy ? setInterval(block, 5) : undefined;
  const options: HttpCheckOptions = { ...HTTP_OPTIONS, timeoutMs: 10_000, body: { maxBytes: c.limit, maxDecodedBytes: c.limit, onExceeded: 'truncate' } };
  const config = { baseUrl: `${c.tls ? 'https' : 'http'}://127.0.0.1:${port}`, method: 'GET', path: '/', headers: [], expect: { status: 200 } } as const;
  const result = await runHttpCheck(env, config, options);
  clearInterval(timer);
  await stopServers();
  const summary =
    result.kind === 'response'
      ? { kind: result.kind, state: result.body.state, wire: result.body.wireBytes }
      : { kind: result.kind, code: result.kind === 'failed' ? result.code : null };
  process.stdout.write(`${JSON.stringify({ ...c, sent: body.length, ...summary })}\n`);
}

for (const c of cases) await run(c);
process.stdout.write('done\n');
