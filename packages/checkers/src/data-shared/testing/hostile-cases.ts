// Test code. Seeded cases of malformed, truncated, oversized and out-of-order server answers for the three checkers.
// A case is a script: the fake server answers the n-th chunk it receives with `replies[n]`, then closes or stays silent.

export interface HostileCase {
  readonly name: string;
  readonly replies: readonly Buffer[];
  // close: the server ends the connection after the last reply; hold: it stays open and silent;
  // drip: the last reply is sent byte by byte (a few bytes per write, every byte is its own chunk).
  readonly ending: 'close' | 'hold' | 'drip';
}

// mulberry32: the same seed always gives the same cases.
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(next: () => number, length: number): Buffer {
  return Buffer.from(Array.from({ length }, () => Math.floor(next() * 256)));
}

// ---- PostgreSQL ----

export function int32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value);
  return b;
}

export function int16(value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16BE(value);
  return b;
}

export function cstring(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf8');
}

export function pgMessage(type: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(type, 'latin1'), int32(body.length + 4), body]);
}

export function pgError(code: string, text: string): Buffer {
  return pgMessage('E', Buffer.concat([cstring('SERROR'), cstring(`C${code}`), cstring(`M${text}`), Buffer.from([0])]));
}

export function pgRow(value: string, tag: string): Buffer {
  const field = Buffer.concat([cstring('c'), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)]);
  const data = Buffer.from(value, 'utf8');
  return Buffer.concat([
    pgMessage('T', Buffer.concat([int16(1), field])),
    pgMessage('D', Buffer.concat([int16(1), int32(data.length), data])),
    pgMessage('C', cstring(tag)),
  ]);
}

export const PG_READY = pgMessage('Z', Buffer.from('I'));
export const PG_STARTED = Buffer.concat([
  pgMessage('R', int32(0)),
  pgMessage('S', Buffer.concat([cstring('server_version'), cstring('16.4')])),
  pgMessage('K', Buffer.concat([int32(1), int32(2)])),
  PG_READY,
]);

const errorFields = Buffer.concat([cstring('SERROR'), cstring('C42601'), cstring('Mtext'), Buffer.from([0])]);
const rowField = Buffer.concat([cstring('c'), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0)]);

// Every backend message of the protocol with a well-formed body, plus types that do not exist.
export const PG_BACKEND_MESSAGES: readonly (readonly [label: string, type: string, body: Buffer])[] = [
  ['AuthenticationOk', 'R', int32(0)],
  ['AuthenticationKerberosV5', 'R', int32(2)],
  ['AuthenticationCleartextPassword', 'R', int32(3)],
  ['AuthenticationMD5Password', 'R', Buffer.concat([int32(5), Buffer.from([1, 2, 3, 4])])],
  ['AuthenticationGSS', 'R', int32(7)],
  ['AuthenticationGSSContinue', 'R', Buffer.concat([int32(8), Buffer.from('data')])],
  ['AuthenticationSSPI', 'R', int32(9)],
  ['AuthenticationSASL', 'R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0])])],
  ['AuthenticationSASLContinue', 'R', Buffer.concat([int32(11), Buffer.from('r=abc,s=c2FsdA==,i=4096')])],
  ['AuthenticationSASLFinal', 'R', Buffer.concat([int32(12), Buffer.from('v=c2ln')])],
  ['AuthenticationUnknown', 'R', int32(99)],
  ['ParameterStatus', 'S', Buffer.concat([cstring('TimeZone'), cstring('UTC')])],
  ['BackendKeyData', 'K', Buffer.concat([int32(1), int32(2)])],
  ['ReadyForQuery', 'Z', Buffer.from('I')],
  ['CommandComplete', 'C', cstring('SELECT 1')],
  ['ErrorResponse', 'E', errorFields],
  ['NoticeResponse', 'N', errorFields],
  ['RowDescription', 'T', Buffer.concat([int16(1), rowField])],
  ['DataRow', 'D', Buffer.concat([int16(1), int32(1), Buffer.from('1')])],
  ['NotificationResponse', 'A', Buffer.concat([int32(1), cstring('channel'), cstring('payload')])],
  ['CopyInResponse', 'G', Buffer.concat([Buffer.from([0]), int16(1), int16(0)])],
  ['CopyOutResponse', 'H', Buffer.concat([Buffer.from([0]), int16(1), int16(0)])],
  ['CopyBothResponse', 'W', Buffer.concat([Buffer.from([0]), int16(1), int16(0)])],
  ['CopyData', 'd', Buffer.from('row')],
  ['CopyDone', 'c', Buffer.alloc(0)],
  ['EmptyQueryResponse', 'I', Buffer.alloc(0)],
  ['ParseComplete', '1', Buffer.alloc(0)],
  ['BindComplete', '2', Buffer.alloc(0)],
  ['CloseComplete', '3', Buffer.alloc(0)],
  ['NoData', 'n', Buffer.alloc(0)],
  ['PortalSuspended', 's', Buffer.alloc(0)],
  ['ParameterDescription', 't', Buffer.concat([int16(1), int32(23)])],
  ['FunctionCallResponse', 'V', Buffer.concat([int32(1), Buffer.from('1')])],
  ['NegotiateProtocolVersion', 'v', Buffer.concat([int32(0), int32(0)])],
  ['NoSuchType', '\x00', Buffer.from('x')],
  ['HighType', '\xff', Buffer.from('x')],
];

function rawLength(type: string, length: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(type, 'latin1'), int32(length), body]);
}

const pgMutations: readonly (readonly [string, (type: string, body: Buffer, next: () => number) => Buffer])[] = [
  ['as is', (t, b) => pgMessage(t, b)],
  ['without the last byte', (t, b) => pgMessage(t, b.subarray(0, Math.max(0, b.length - 1)))],
  ['cut in half', (t, b) => pgMessage(t, b.subarray(0, b.length >> 1))],
  ['empty', (t) => pgMessage(t, Buffer.alloc(0))],
  ['longer than declared', (t, b) => rawLength(t, b.length + 4, Buffer.concat([b, Buffer.from('tail')]))],
  ['shorter than declared', (t, b) => rawLength(t, b.length + 1000, b)],
  ['length 0', (t, b) => rawLength(t, 0, b)],
  ['length 3', (t, b) => rawLength(t, 3, b)],
  ['length -1', (t, b) => rawLength(t, -1, b)],
  ['length 2^31-1', (t, b) => rawLength(t, 0x7fffffff, b)],
  ['without zero bytes', (t, b) => pgMessage(t, Buffer.from(b.map((x) => (x === 0 ? 0x41 : x))))],
  ['count -1', (t, b) => pgMessage(t, Buffer.concat([int16(-1), b.subarray(2)]))],
  ['count 32767', (t, b) => pgMessage(t, Buffer.concat([int16(0x7fff), b.subarray(2)]))],
  ['inner length -2', (t, b) => pgMessage(t, Buffer.concat([b.subarray(0, 2), int32(-2), b.subarray(6)]))],
  ['inner length 2^31-1', (t, b) => pgMessage(t, Buffer.concat([b.subarray(0, 2), int32(0x7fffffff), b.subarray(6)]))],
  ['with a trailing byte', (t, b) => pgMessage(t, Buffer.concat([b, Buffer.from([0])]))],
  ['random body', (t, _b, next) => pgMessage(t, randomBytes(next, 1 + Math.floor(next() * 200)))],
  ['100 times', (t, b) => Buffer.concat(Array.from({ length: 100 }, () => pgMessage(t, b)))],
];

export function postgresCases(seed: number): HostileCase[] {
  const next = prng(seed);
  const done = (tag: string): Buffer => Buffer.concat([pgMessage('C', cstring(tag)), PG_READY]);
  // where the bad message is put: as the first answer, after the login, inside an open result, at the start of a query
  const phases: readonly (readonly [string, readonly Buffer[]])[] = [
    ['login', []],
    ['after AuthenticationOk', [Buffer.concat([pgMessage('R', int32(0))])]],
    ['first query', [PG_STARTED]],
    ['probe', [PG_STARTED, done('BEGIN'), done('SET'), pgMessage('T', Buffer.concat([int16(1), rowField]))]],
  ];
  const out: HostileCase[] = [];
  for (const [label, type, body] of PG_BACKEND_MESSAGES) {
    for (const [mutation, apply] of pgMutations) {
      for (const [phase, prefix] of phases) {
        const bad = apply(type, body, next);
        // a phase whose last prefix entry is an unfinished answer gets the bad bytes glued to it
        const glue = phase === 'probe' || phase === 'after AuthenticationOk';
        const replies = glue ? [...prefix.slice(0, -1), Buffer.concat([prefix.at(-1) ?? Buffer.alloc(0), bad])] : [...prefix, bad];
        out.push({ name: `${phase} / ${label} / ${mutation}`, replies, ending: 'close' });
      }
    }
  }
  // SCRAM with hostile parameters: the client nonce cannot be guessed, so the server answers with garbage or huge counts
  for (const text of ['', 'r=', 'r=x', 'r=x,s=,i=', 'r=x,s=QQ==,i=2147483647', 'r=x,s=QQ==,i=99999999999999999999', ',,,,', 'm=ext', '='.repeat(1500), 'r=x,s=QQ==,i=-1']) {
    out.push({
      name: `sasl / ${text.slice(0, 30)}`,
      replies: [pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0])])), pgMessage('R', Buffer.concat([int32(11), Buffer.from(text)]))],
      ending: 'close',
    });
  }
  for (const mechanisms of [['SCRAM-SHA-256-PLUS'], [], ['X'.repeat(1500)], Array.from({ length: 300 }, () => 'SCRAM-SHA-256')]) {
    out.push({
      name: `sasl mechanisms / ${mechanisms.length}`,
      replies: [pgMessage('R', Buffer.concat([int32(10), ...mechanisms.map(cstring), Buffer.from([0])]))],
      ending: 'close',
    });
  }
  for (let i = 0; i < 100; i += 1) {
    out.push({ name: `noise ${i}`, replies: [randomBytes(next, 1 + Math.floor(next() * 64))], ending: 'close' });
  }
  // a valid login delivered one byte at a time must still work or fail cleanly
  out.push({ name: 'drip / login', replies: [PG_STARTED], ending: 'drip' });
  out.push({ name: 'hold / silence', replies: [], ending: 'hold' });
  out.push({ name: 'hold / half a header', replies: [Buffer.from('R\0\0')], ending: 'hold' });
  return out;
}

// ---- Redis ----

export function redisBulk(text: string): Buffer {
  return Buffer.from(`$${Buffer.byteLength(text)}\r\n${text}\r\n`);
}

export function redisCases(seed: number): HostileCase[] {
  const next = prng(seed);
  const bad: (readonly [string, Buffer])[] = [];
  const types = ['+', '-', ':', '$', '*', '_', '#', ',', '(', '!', '=', '%', '~', '>', '|', '.', '\x00', '\xff', 'H'];
  const tails = [
    '\r\n', 'OK\r\n', 'PONG\r\n', '1\r\n', '0\r\n\r\n', '-1\r\n', '-2\r\n', '4294967295\r\n', '4294967296\r\n', '999999999999999999999\r\n', '1e9\r\n',
    '2\r\nab', '2\r\nabc\r\n', '3\r\na\r\n', 'NaN\r\n', '+5\r\nhello\r\n', ' 5\r\nhello\r\n', '5 \r\nhello\r\n', '\n', '\r', 'x\n\r\n', 'a\rb\r\n',
    '1\r\n+subscribe\r\n', '3\r\n+message\r\n+a\r\n+b\r\n', '?\r\n', '1\r\n$-1\r\n', 'OK\r\n+OK\r\n+OK\r\n', 'WRONGPASS x\r\n', `${'y'.repeat(20_000)}`, `${'y'.repeat(20_000)}\r\n`,
  ];
  for (const type of types) for (const tail of tails) bad.push([`${JSON.stringify(type)}${JSON.stringify(tail.slice(0, 24))}`, Buffer.from(type + tail, 'latin1')]);
  bad.push(['deep array', Buffer.from('*1\r\n'.repeat(50_000))]);
  bad.push(['wide array', Buffer.from(`*100000\r\n${'+a\r\n'.repeat(100_000)}`)]);
  bad.push(['announced 500 MB', Buffer.concat([Buffer.from('$500000000\r\n'), Buffer.alloc(64 * 1024, 97)])]);
  bad.push(['push frames', Buffer.from('>2\r\n+invalidate\r\n+x\r\n'.repeat(1000))]);
  for (let i = 0; i < 100; i += 1) bad.push([`noise ${i}`, randomBytes(next, 1 + Math.floor(next() * 64))]);
  const out: HostileCase[] = [];
  for (const [name, bytes] of bad) {
    out.push({ name: `ping / ${name}`, replies: [bytes], ending: 'close' });
    out.push({ name: `info / ${name}`, replies: [Buffer.from('+PONG\r\n'), bytes], ending: 'close' });
  }
  for (const text of ['', ':', 'redis_version', 'redis_version:\r\n', '\r\n'.repeat(100_000), 'a:'.repeat(50_000), `used_memory:${'9'.repeat(1000)}\r\nmaxmemory:1\r\n`, '\0\0\0']) {
    out.push({ name: `info text / ${JSON.stringify(text.slice(0, 20))}`, replies: [Buffer.from('+PONG\r\n'), redisBulk(text)], ending: 'close' });
  }
  out.push({ name: 'hold / silence', replies: [], ending: 'hold' });
  out.push({ name: 'hold / half a bulk', replies: [Buffer.from('+PONG\r\n'), Buffer.from('$100\r\nabc')], ending: 'hold' });
  out.push({ name: 'drip / valid', replies: [Buffer.from('+PONG\r\n'), redisBulk('redis_version:7.4.1\r\n')], ending: 'drip' });
  return out;
}

// ---- RabbitMQ (HTTP) ----

export function httpResponse(body: string, status = '200 OK', headers = ''): Buffer {
  return Buffer.from(`HTTP/1.1 ${status}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n${headers}\r\n${body}`);
}

export function rabbitCases(seed: number): HostileCase[] {
  const next = prng(seed);
  const raw = (text: string): Buffer => Buffer.from(text, 'latin1');
  const bad: (readonly [string, Buffer])[] = [
    ['empty', raw('\r\n\r\n')],
    ['no status', raw('HTTP/1.1\r\n\r\n')],
    ['status 000', raw('HTTP/1.1 000 X\r\n\r\n')],
    ['status 99', raw('HTTP/1.1 99 X\r\n\r\n')],
    ['status 1000', raw('HTTP/1.1 1000 X\r\n\r\n')],
    ['http/0.9', raw('[]')],
    ['http/2 preface', raw('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')],
    ['http/3.0', raw('HTTP/3.0 200 OK\r\n\r\n')],
    ['continue forever', raw('HTTP/1.1 100 Continue\r\n\r\n'.repeat(1000))],
    ['early hints', raw(`HTTP/1.1 103 Early Hints\r\nlink: x\r\n\r\n`.repeat(200))],
    ['switching protocols', raw('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\nxxxx')],
    ['switching without upgrade', raw('HTTP/1.1 101 X\r\n\r\n')],
    ['bad header', raw('HTTP/1.1 200 OK\r\n: x\r\n\r\n')],
    ['header without colon', raw('HTTP/1.1 200 OK\r\nabc\r\n\r\n')],
    ['header with nul', raw('HTTP/1.1 200 OK\r\na: b\0c\r\n\r\n')],
    ['folded header', raw('HTTP/1.1 200 OK\r\na: b\r\n c\r\n\r\n')],
    ['huge header', raw(`HTTP/1.1 200 OK\r\na: ${'b'.repeat(200_000)}\r\n\r\n`)],
    ['endless header line', raw(`HTTP/1.1 200 OK\r\na: ${'b'.repeat(200_000)}`)],
    ['many headers', raw(`HTTP/1.1 200 OK\r\n${'a: b\r\n'.repeat(20_000)}\r\n`)],
    ['content-length -1', raw('HTTP/1.1 200 OK\r\ncontent-length: -1\r\n\r\n')],
    ['content-length huge', raw('HTTP/1.1 200 OK\r\ncontent-length: 99999999999999999999\r\n\r\n')],
    ['content-length 500 MB', raw('HTTP/1.1 200 OK\r\ncontent-length: 500000000\r\n\r\n[')],
    ['two content-lengths', raw('HTTP/1.1 200 OK\r\ncontent-length: 1\r\ncontent-length: 2\r\n\r\n[]')],
    ['length and chunked', raw('HTTP/1.1 200 OK\r\ncontent-length: 2\r\ntransfer-encoding: chunked\r\n\r\n2\r\n[]\r\n0\r\n\r\n')],
    ['short body', raw('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n[]')],
    ['extra body', raw('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n[]HTTP/1.1 200 OK\r\n\r\n')],
    ['bad chunk size', raw('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n[]\r\n0\r\n\r\n')],
    ['huge chunk size', raw('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nffffffffffffffffff\r\n[]')],
    ['negative chunk size', raw('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n-1\r\n[]')],
    ['endless chunk extension', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2;${'x'.repeat(200_000)}`)],
    ['one byte chunks', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${'1\r\n \r\n'.repeat(60_000)}0\r\n\r\n`)],
    ['trailers', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\n[]\r\n0\r\n${'a: b\r\n'.repeat(5000)}\r\n`)],
    ['gzip announced', raw('HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 2\r\n\r\n[]')],
    ['br announced', raw('HTTP/1.1 200 OK\r\ncontent-encoding: br, gzip, x\r\ncontent-length: 2\r\n\r\n[]')],
    ['transfer gzip', raw('HTTP/1.1 200 OK\r\ntransfer-encoding: gzip, chunked\r\n\r\n2\r\n[]\r\n0\r\n\r\n')],
    ['redirect', raw('HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n')],
    ['redirect loop', raw('HTTP/1.1 307 X\r\nlocation: /\r\ncontent-length: 0\r\n\r\n')],
    ['upgrade h2c', raw('HTTP/1.1 426 Upgrade Required\r\nupgrade: h2c\r\ncontent-length: 0\r\n\r\n')],
    ['keep-alive negative', raw('HTTP/1.1 200 OK\r\nkeep-alive: timeout=-5\r\nconnection: keep-alive\r\ncontent-length: 2\r\n\r\n[]')],
    ['keep-alive nan', raw('HTTP/1.1 200 OK\r\nkeep-alive: timeout=1e999\r\nconnection: keep-alive\r\ncontent-length: 2\r\n\r\n[]')],
    ['invalid utf-8', Buffer.concat([raw('HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\n'), Buffer.from([0xff, 0xfe, 0x22, 0x80])])],
    ['deep json', httpResponse('['.repeat(50_000))],
    ['deep closed json', httpResponse('['.repeat(20_000) + ']'.repeat(20_000))],
    ['wide json', httpResponse(`[${'{},'.repeat(15_000)}{}]`)],
    ['proto keys', httpResponse('[{"__proto__":{"name":"x"},"constructor":1}]')],
    ['numbers', httpResponse('[{"name":"a","messages_ready":1e400,"consumers":-0}]')],
    ['items of wrong types', httpResponse('{"items":[null,1,"a",[],{"name":{}}]}')],
    ['header constructor', raw('HTTP/1.1 200 OK\r\nconstructor: x\r\ncontent-length: 2\r\n\r\n[]')],
    ['header __proto__', raw('HTTP/1.1 200 OK\r\n__proto__: x\r\n__proto__: y\r\ncontent-length: 2\r\n\r\n[]')],
    ['header hasownproperty', raw('HTTP/1.1 200 OK\r\nhasOwnProperty: x\r\ntoString: y\r\nvalueOf: z\r\ncontent-length: 2\r\n\r\n[]')],
    ['trailer __proto__', raw('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ntrailer: __proto__\r\n\r\n2\r\n[]\r\n0\r\n__proto__: x\r\nconstructor: y\r\n\r\n')],
    ['close-delimited body', raw('HTTP/1.1 200 OK\r\n\r\n[]')],
    ['one byte chunks over the limit', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${'1\r\n \r\n'.repeat(200_000)}0\r\n\r\n`)],
    ['two answers', Buffer.concat([httpResponse('[]'), httpResponse('[]')])],
    ['not http', raw('-ERR unknown command\r\n')],
    ['tls alert', Buffer.from([0x15, 3, 1, 0, 2, 2, 40])],
  ];
  for (let i = 0; i < 100; i += 1) bad.push([`noise ${i}`, randomBytes(next, 1 + Math.floor(next() * 64))]);
  const valid = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n2\r\n[]\r\n0\r\n\r\n';
  for (let cut = 1; cut < valid.length; cut += 2) bad.push([`cut at ${cut}`, raw(valid.slice(0, cut))]);
  for (let i = 0; i < 150; i += 1) {
    const bytes = raw(valid);
    const at = Math.floor(next() * bytes.length);
    bytes[at] = Math.floor(next() * 256);
    bad.push([`flip ${i}`, bytes]);
  }
  const out: HostileCase[] = [];
  const ok = httpResponse('{"status":"ok"}');
  for (const [name, bytes] of bad) {
    out.push({ name: `health / ${name}`, replies: [bytes], ending: 'close' });
    out.push({ name: `queues / ${name}`, replies: [ok, bytes], ending: 'close' });
  }
  out.push({ name: 'hold / silence', replies: [], ending: 'hold' });
  out.push({ name: 'hold / half a head', replies: [raw('HTTP/1.1 200 OK\r\n')], ending: 'hold' });
  out.push({ name: 'hold / half a body', replies: [raw('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n[')], ending: 'hold' });
  out.push({ name: 'drip / valid', replies: [ok, httpResponse('[]')], ending: 'drip' });
  return out;
}
