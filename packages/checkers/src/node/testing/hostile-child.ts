// Test code only, run by hostile.test.ts in a process of its own: hostile and broken HTTP servers against runNode.
import type net from 'node:net';
import { runNode } from '../node.ts';
import type { CheckRun } from '../shared/result.ts';
import { Monitor } from '../shared/testing/monitor.ts';
import { corrupt, http, listen, loopback, onRequest, random } from '../shared/testing/server.ts';
import { testCertificate } from '../shared/testing/x509.ts';
import { NODE_SAMPLE, scrape } from './scrape.ts';

const monitor = new Monitor();
const seed = Number(process.env.SEED ?? '1');
const pick = random(seed);

function check(port: number, timeoutMs: number, secure = false, ca: string | null = null): Promise<CheckRun<unknown>> {
  const url = `${secure ? 'https' : 'http'}://node.test:${port}/metrics`;
  return runNode({ ...NODE_SAMPLE, url }, {
    timeoutMs,
    approve: loopback().approve,
    ca,
    nowMs: 1_700_000_000_000,
    previous: null,
    rules: { ignoredFsTypes: ['tmpfs'], cpuIdleModes: ['idle'], maxSampleAgeMs: 600_000, onDenied: 'fail' },
  });
}

async function one(name: string, timeoutMs: number, behave: (socket: net.Socket) => void, expected?: string): Promise<void> {
  const server = await listen((socket) => onRequest(socket, () => behave(socket)));
  const result = await monitor.run(name, () => check(server.port, timeoutMs));
  const code = result.error?.code ?? result.outcome;
  if (expected !== undefined && !expected.split('|').includes(code)) monitor.note(`${name}: ${code}`);
  await server.close();
}

// ---- cases that ended or froze the process in other checkers ----
const body = scrape();
for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
  await one(`header ${name}`, 2000, (s) => s.end(http(200, body, { [name]: 'x' })), 'no_data');
  await one(`header ${name} twice`, 2000, (s) => s.end(`HTTP/1.1 200 OK\r\n${name}: a\r\n${name}: b\r\nContent-Length: ${body.length}\r\n\r\n${body}`), 'no_data');
  await one(`early hints ${name}`, 2000, (s) => s.end(Buffer.concat([Buffer.from(`HTTP/1.1 103 X\r\n${name}: x\r\n\r\n`), http(200, body)])), 'no_data');
  await one(
    `trailer ${name}`,
    2000,
    (s) => s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: ${name}\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n${name}: x\r\n\r\n`),
    'no_data',
  );
}
const tiny = Buffer.from('1\r\na\r\n'.repeat(400_000));
await one('one-byte chunks', 20_000, (s) => s.end(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'), tiny])), 'too_large');
await one('switching protocols', 2000, (s) => s.end('HTTP/1.1 101 X\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nrest'), 'bad_response');
await one('switching protocols without headers', 2000, (s) => s.end('HTTP/1.1 101 X\r\n\r\n'), 'bad_response|connection_closed|http_status');
await one('informational flood', 600, (s) => {
  const flood = Buffer.from('HTTP/1.1 102 X\r\n\r\n'.repeat(200));
  const more = (): void => {
    while (!s.destroyed && s.write(flood));
  };
  s.on('drain', more);
  more();
}, 'timeout');
await one('endless header', 4000, (s) => {
  const more = (): void => {
    while (!s.destroyed && s.write(Buffer.alloc(16_384, 'a')));
  };
  s.write('HTTP/1.1 200 OK\r\nX: ');
  s.on('drain', more);
  more();
}, 'too_large|bad_response|connection_closed');
await one('endless body', 10_000, (s) => {
  const more = (): void => {
    while (!s.destroyed && s.write(Buffer.alloc(65_536, '#')));
  };
  s.write('HTTP/1.1 200 OK\r\n\r\n');
  s.on('drain', more);
  more();
}, 'too_large');
await one('huge content-length', 2000, (s) => s.write('HTTP/1.1 200 OK\r\nContent-Length: 99999999999\r\n\r\n'), 'too_large');
await one('data behind the answer', 2000, (s) => s.end(Buffer.concat([http(200, body), http(200, body), Buffer.from('garbage')])), 'no_data|connection_closed|bad_response');
await one('silent', 150, () => undefined, 'timeout');
await one('closed at once', 2000, (s) => s.end(), 'connection_closed');
await one('reset at once', 2000, (s) => s.resetAndDestroy(), 'connection_closed');
for (const framing of ['length', 'close', 'chunked'] as const) {
  for (const end of ['fin', 'rst', 'late-rst'] as const) {
    for (const size of [1000, 200_000]) {
      const text = `${'# filler\n'.repeat(Math.ceil(size / 9))}${body}`;
      const head = { length: `Content-Length: ${text.length}\r\n`, close: '', chunked: 'Transfer-Encoding: chunked\r\n' }[framing];
      const sent = framing === 'chunked' ? `${text.length.toString(16)}\r\n${text}\r\n0\r\n\r\n` : text;
      await one(`${framing} ${end} ${size}`, 3000, (s) => {
        s.write(`HTTP/1.1 200 OK\r\n${head}\r\n`);
        s.write(sent, () => {
          if (end === 'fin') s.end();
          else if (end === 'rst') s.resetAndDestroy();
          else setTimeout(() => s.resetAndDestroy(), 60).unref();
        });
      }, framing === 'close' && end !== 'fin' ? 'connection_closed' : end === 'rst' ? 'no_data|connection_closed' : 'no_data');
    }
  }
}
const part = body.slice(0, body.indexOf('\n', 200) + 1);
await one('cut inside content-length', 2000, (s) => s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${part}`), 'connection_closed');
await one('cut inside a chunk', 2000, (s) => s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${part}`), 'connection_closed|bad_response');

// ---- seeded: changed bytes of good answers ----
const good = [
  http(200, body),
  Buffer.from(`HTTP/1.1 200 OK\r\n\r\n${body}`),
  Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-A: b\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`),
];
let answer: Buffer = Buffer.alloc(0);
let end = 0;
const fuzzed = await listen((socket) =>
  onRequest(socket, () => {
    if (end === 0) socket.write(answer, () => socket.resetAndDestroy());
    else socket.end(answer);
  }),
);
for (let i = 0; i < 1200; i += 1) {
  answer = corrupt(good[i % good.length] ?? Buffer.alloc(0), pick);
  end = pick(4);
  await monitor.run(`seed ${seed} case ${i}`, () => check(fuzzed.port, 400));
}
await fuzzed.close();

// ---- seeded: certificates with arbitrary content and a valid signature, trusted by the check ----
// The last bytes are the extensions: changed in place, most of these certificates can still be loaded.
const inPlace = (tbs: Buffer): Buffer => {
  const changed = Buffer.from(tbs);
  for (let i = 0; i <= pick(3); i += 1) changed[changed.length - 1 - pick(60)] = pick(256);
  return changed;
};
for (let i = 0; i < 400; i += 1) {
  const certificate = testCertificate({ dns: ['node.test'], mutate: (tbs) => (i === 0 ? tbs : i % 4 === 0 ? corrupt(tbs, pick) : inPlace(tbs)) });
  let server;
  try {
    server = await listen((socket) => onRequest(socket, () => socket.end(http(200, body))), certificate);
  } catch {
    continue; // OpenSSL of the server does not take it either
  }
  const { port } = server;
  await monitor.run(`certificate ${seed}/${i}`, () => check(port, 1000, true, certificate.cert));
  await server.close();
}
// ---- seeded: bytes instead of a TLS handshake ----
const ca = testCertificate({ dns: ['node.test'] }).cert;
const noise = await listen((socket) => {
  socket.on('data', () => {
    const type = [0x14, 0x15, 0x16, 0x17, 0x48][pick(5)] ?? 0;
    const size = pick(300);
    const bytes = Buffer.alloc(size, pick(256));
    bytes.forEach((_b, at) => (bytes[at] = pick(256)));
    socket.end(Buffer.concat([Buffer.from([type, 3, 3, size >> 8, size & 0xff]), bytes]));
  });
});
for (let i = 0; i < 100; i += 1) await monitor.run(`handshake ${seed}/${i}`, () => check(noise.port, 1000, true, ca));
await noise.close();
monitor.report();
