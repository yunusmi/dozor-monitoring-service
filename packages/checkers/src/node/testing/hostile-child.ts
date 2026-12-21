// Test code only, run by hostile.test.ts in a process of its own: hostile and broken HTTP servers against runNode.
import type net from 'node:net';
import { runNode } from '../node.ts';
import type { CheckRun } from '../shared/result.ts';
import { Monitor } from '../shared/testing/monitor.ts';
import { OUTCOMES, collidingNumbers } from '../shared/testing/rules.ts';
import { corrupt, http, listen, loopback, onRequest, random } from '../shared/testing/server.ts';
import { testCertificate } from '../shared/testing/x509.ts';
import { NODE_SAMPLE, scrape } from './scrape.ts';

const monitor = new Monitor();
const seed = Number(process.env.SEED ?? '1');
const pick = random(seed);

function check(port: number, timeoutMs: number, secure = false, ca: string | null = null): Promise<CheckRun<unknown>> {
  const url = `${secure ? 'https' : 'http'}://node.test:${port}/metrics`;
  return runNode({ ...NODE_SAMPLE, url, ...(ca === null ? {} : { ca: { secret: 'node-ca' } }) }, {
    timeoutMs,
    approve: loopback().approve,
    ca,
    nowMs: 1_700_000_000_000,
    previous: null,
    rules: { ignoredFsTypes: ['tmpfs'], cpuIdleModes: ['idle'], maxSampleAgeMs: 600_000, cpuStepBackS: 0, withoutPreviousSample: 'no_data', outcomes: OUTCOMES },
  });
}
/** The normal suite runs a part of the seeded cases, testing/long-fuzz.ts all of them. */
const share = process.env.LONG === '1' ? 1 : 0.2;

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
// 400,000 one-byte chunks and no last chunk. Up to Node 22 each chunk is a piece of its own and the limit of pieces ends the
// run (bad_response); from Node 26 on the parser joins the chunks of one socket read, the limit is not reached and the body
// is cut by the end of the connection (connection_closed). The limit itself: shared/http.test.ts.
const tiny = Buffer.from('1\r\na\r\n'.repeat(400_000));
const chunkedHead = Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
await one('one-byte chunks', 20_000, (s) => s.end(Buffer.concat([chunkedHead, tiny])), 'bad_response|connection_closed');
// With the last chunk the body is complete: refused on either Node, by the limit or as no page of metrics.
await one('one-byte chunks with an end', 20_000, (s) => s.end(Buffer.concat([chunkedHead, tiny, Buffer.from('0\r\n\r\n')])), 'bad_response');
// A right answer in one-byte chunks, fewer than the limit: read on either Node.
const byByte = Buffer.from([...Buffer.from(body)].map((b) => `1\r\n${String.fromCharCode(b)}\r\n`).join('') + '0\r\n\r\n', 'latin1');
await one('a scrape in one-byte chunks', 20_000, (s) => s.end(Buffer.concat([chunkedHead, byByte])), 'no_data');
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
  s.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nfffffff\r\n');
  s.on('drain', more);
  more();
}, 'bad_response');
// ---- texts of the target that would fill few buckets if they were keys ----
const numbers = collidingNumbers(40_000);
// Texts of 16,384 characters and more are hashed by their length alone: as long as a label can be, several times in one process.
const long = http(200, Array.from({ length: 600 }, (_v, i) => `node_filesystem_size_bytes{device="${'d'.repeat(4096)}",fstype="x",mountpoint="${`${i}-`.padStart(4096, 'm')}"} 1\n`).join(''));
for (let i = 0; i < 4; i += 1) await one(`long labels ${i}`, 5000, (s) => s.end(long), 'no_data');
await one('labels that are too long', 5000, (s) => s.end(http(200, `node_x{a="${'x'.repeat(20_000)}"} 1\n`.repeat(300))), 'bad_response');
const series = (metric: string, label: string) => numbers.map((n) => `${metric}{device="d",fstype="x",${label}="${n}"} 1\n`).join('');
await one('colliding mount points', 5000, (s) => s.end(http(200, series('node_filesystem_size_bytes', 'mountpoint'))), 'no_data');
await one('colliding cpu names', 5000, (s) => s.end(http(200, numbers.slice(0, 8000).map((n) => `node_cpu_seconds_total{cpu="${n}",mode="${n}"} 1\n`).join(''))), 'no_data');
await one('colliding header names', 5000, (s) => s.end(`HTTP/1.1 200 OK\r\n${numbers.slice(0, 1500).map((n) => `${n}: x\r\n`).join('')}Content-Length: 0\r\n\r\n`), 'bad_response');
await one('many labels', 5000, (s) => s.end(http(200, `m{${Array.from({ length: 64 }, (_v, i) => `a${i}="${'x'.repeat(900)}"`).join(',')}} 1\n`.repeat(130))), 'bad_response');
await one('huge content-length', 300, (s) => s.write('HTTP/1.1 200 OK\r\nContent-Length: 99999999999\r\n\r\n'), 'timeout');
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
      }, framing === 'close' ? (end === 'rst' ? 'bad_response|connection_closed' : 'bad_response') : end === 'rst' ? 'no_data|connection_closed' : 'no_data');
    }
  }
}
const part = body.slice(0, body.indexOf('\n', 200) + 1);
await one('cut inside content-length', 2000, (s) => s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${part}`), 'connection_closed');
await one('cut inside a chunk', 2000, (s) => s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${part}`), 'connection_closed|bad_response');

// ---- seeded: changed bytes of good answers ----
const good = [
  http(200, body),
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
for (let i = 0; i < 1200 * share; i += 1) {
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
for (let i = 0; i < 400 * share; i += 1) {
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
for (let i = 0; i < 100 * share; i += 1) await monitor.run(`handshake ${seed}/${i}`, () => check(noise.port, 1000, true, ca));
await noise.close();
monitor.report();
