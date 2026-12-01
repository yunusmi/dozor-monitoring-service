// Test code. Seeded cases of malformed, truncated, oversized and out-of-order server answers for the three checkers.
// A case is a script: the fake server answers the n-th chunk it receives with `replies[n]`. The bad bytes stand in front of or in
// place of one answer of an otherwise correct conversation, so a checker that wrongly accepts them goes on and passes. Whether a
// case may pass is decided by an oracle (oracles.ts), never by its name.
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { pgMayPrecede, rabbitMayAnswer, redisMayReply, type PgPlace } from './oracles.ts';

export const HOSTILE_PASSWORD = 'hostile-test-value';

// A reply that depends on what the client sent (SCRAM): bytes, or a function of the received chunk.
export type Reply = Buffer | ((received: Buffer) => Buffer);

export interface HostileCase {
  readonly name: string;
  // A function that makes the replies anew: a SCRAM server has a state.
  readonly replies: () => readonly Reply[];
  // close: the server ends the connection after the last reply, or when the client has nothing more to say;
  // hold: it stays open and silent; drip: the last reply is sent byte by byte, then the connection ends.
  readonly ending: 'close' | 'hold' | 'drip';
  // A passed check of this case is not a wrong acceptance.
  readonly mayPass: boolean;
  // The conversation is correct: the check has to pass.
  readonly mustPass: boolean;
  // The check is configured with a password.
  readonly password: boolean;
}

function scripted(name: string, replies: readonly Reply[], over: Partial<Omit<HostileCase, 'name' | 'replies'>> = {}): HostileCase {
  return { name, replies: () => replies, ending: 'close', mayPass: false, mustPass: false, password: false, ...over };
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

const pgDone = (tag: string): Buffer => Buffer.concat([pgMessage('C', cstring(tag)), PG_READY]);
const pgDescription = pgMessage('T', Buffer.concat([int16(1), rowField]));
const pgProbeRow = Buffer.concat([pgMessage('D', Buffer.concat([int16(1), int32(1), Buffer.from('1')])), pgMessage('C', cstring('SELECT 1')), PG_READY]);
const pgVersion = Buffer.concat([pgRow('16.4', 'SHOW'), PG_READY]);
// the answers to BEGIN, SET LOCAL, SELECT 1, SHOW and ROLLBACK
const pgQueries: readonly Buffer[] = [pgDone('BEGIN'), pgDone('SET'), Buffer.concat([pgDescription, pgProbeRow]), pgVersion, pgDone('ROLLBACK')];

const SASL = pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0])]));

// The two answers of a real SCRAM-SHA-256 server that knows the password.
// `template` is its first message: {nonce} stands for the nonce of the client. The server computes honestly with whatever it sent.
function scramServer(template = '{nonce}server'): { first: (received: Buffer) => Buffer; final: (received: Buffer) => Buffer } {
  const ownSalt = Buffer.from('0123456789abcdef');
  let salt = ownSalt;
  let iterations = 1;
  let clientFirst = '';
  let serverFirst = '';
  const mac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();
  return {
    first: (received) => {
      clientFirst = /n=\*,r=[!-+\--~]+$/.exec(received.toString('latin1'))?.[0] ?? '';
      const nonce = clientFirst.slice(6);
      const sent = (template === '{nonce}server' ? `r={nonce}server,s=${ownSalt.toString('base64')},i=1` : template).replace('{nonce}', nonce);
      const part = (key: string): string => new RegExp(`(?:^|,)${key}=([^,]*)`).exec(sent)?.[1] ?? '';
      salt = Buffer.from(part('s'), 'base64');
      // what a client would have to compute; a count nobody can compute is left out
      iterations = /^[1-9]\d{0,5}$/.test(part('i')) && Number(part('i')) <= 200_000 ? Number(part('i')) : 1;
      // the client signs the three attributes it read, not the text it got
      serverFirst = `r=${part('r')},s=${part('s')},i=${part('i')}`;
      return pgMessage('R', Buffer.concat([int32(11), Buffer.from(sent)]));
    },
    final: (received) => {
      const [withoutProof = ''] = received.toString('latin1', 5).split(',p=');
      const salted = pbkdf2Sync(HOSTILE_PASSWORD, salt, iterations, 32, 'sha256');
      const message = `${clientFirst},${serverFirst},${withoutProof}`;
      // the proof of the client is checked as a real server would
      const clientKey = mac(salted, 'Client Key');
      const signature = mac(createHash('sha256').update(clientKey).digest(), message);
      const proof = Buffer.from(clientKey.map((byte, i) => byte ^ (signature[i] ?? 0))).toString('base64');
      if (received.toString('latin1').split(',p=')[1] !== proof) return pgError('28P01', 'wrong proof');
      return pgMessage('R', Buffer.concat([int32(12), Buffer.from(`v=${mac(mac(salted, 'Server Key'), message).toString('base64')}`)]));
    },
  };
}

export function postgresCases(seed: number): HostileCase[] {
  const next = prng(seed);
  const join = (...parts: readonly Buffer[]): Buffer => Buffer.concat(parts);
  const ok = pgMessage('R', int32(0));
  const rest = PG_STARTED.subarray(ok.length);
  // where the bad message is put into a correct conversation, and what may stand there
  const phases: readonly (readonly [string, PgPlace, (bad: Buffer) => readonly Reply[]])[] = [
    ['login', 'login', (bad) => [join(bad, PG_STARTED), ...pgQueries]],
    ['after AuthenticationOk', 'starting', (bad) => [join(ok, bad, rest), ...pgQueries]],
    ['first query', 'ready', (bad) => [PG_STARTED, join(bad, pgDone('BEGIN')), ...pgQueries.slice(1)]],
    ['probe', 'ready', (bad) => [PG_STARTED, pgDone('BEGIN'), pgDone('SET'), join(pgDescription, bad, pgProbeRow), ...pgQueries.slice(3)]],
    ['scram, before the first message of the server', 'scram', (bad) => { const s = scramServer(); return [SASL, (r) => join(bad, s.first(r)), (r) => join(s.final(r), PG_STARTED), ...pgQueries]; }],
    ['scram, before the proof of the server', 'scram', (bad) => { const s = scramServer(); return [SASL, s.first, (r) => join(bad, s.final(r), PG_STARTED), ...pgQueries]; }],
    ['scram, after the proof of the server', 'scram', (bad) => { const s = scramServer(); return [SASL, s.first, (r) => join(s.final(r), bad, PG_STARTED), ...pgQueries]; }],
    ['scram, after AuthenticationOk', 'starting', (bad) => { const s = scramServer(); return [SASL, s.first, (r) => join(s.final(r), ok, bad, rest), ...pgQueries]; }],
    ['scram, first query', 'ready', (bad) => { const s = scramServer(); return [SASL, s.first, (r) => join(s.final(r), PG_STARTED), join(bad, pgDone('BEGIN')), ...pgQueries.slice(1)]; }],
  ];
  const out: HostileCase[] = [];
  const none = Buffer.alloc(0);
  for (const [phase, , build] of phases) out.push({ name: `valid / ${phase}`, replies: () => build(none), ending: 'hold', mayPass: true, mustPass: true, password: true });
  for (const [label, type, body] of PG_BACKEND_MESSAGES) {
    for (const [mutation, apply] of pgMutations) {
      for (const [phase, place, build] of phases) {
        const bad = apply(type, body, next);
        out.push({ name: `${phase} / ${label} / ${mutation}`, replies: () => build(bad), ending: 'close', mayPass: pgMayPrecede(bad, place), mustPass: false, password: true });
      }
    }
  }
  // the proof of the server: every byte of it counts
  for (const wrong of ['v=', 'v=AAAA', 'e=other-error', `v=${Buffer.alloc(32).toString('base64')}`, 'v']) {
    const build = (): readonly Reply[] => {
      const s = scramServer();
      return [SASL, s.first, () => join(pgMessage('R', join(int32(12), Buffer.from(wrong))), PG_STARTED), ...pgQueries];
    };
    out.push({ name: `scram proof / ${wrong.slice(0, 20)}`, replies: build, ending: 'close', mayPass: false, mustPass: false, password: true });
  }
  // a server that leaves out a step of SCRAM has not proved that it knows the password
  const unproven: readonly (readonly [string, () => readonly Reply[]])[] = [
    ['no exchange', () => [SASL, PG_STARTED, ...pgQueries]],
    ['no proof', () => { const s = scramServer(); return [SASL, s.first, PG_STARTED, ...pgQueries]; }],
    ['login glued to the first message', () => { const s = scramServer(); return [SASL, (r) => join(s.first(r), PG_STARTED), ...pgQueries]; }],
    ['login glued to the request', () => [join(SASL, PG_STARTED), ...pgQueries]],
  ];
  for (const [what, build] of unproven) out.push({ name: `scram left out / ${what}`, replies: build, ending: 'close', mayPass: false, mustPass: false, password: true });
  // SCRAM with hostile parameters. The server goes on honestly, so a client that accepts them passes.
  const parameters = [
    '', 'r=', 'r=x', 'r={nonce}', 'r=x{nonce},s=QQ==,i=1', 'r={nonce}x,s=,i=1', 'r={nonce}x,s=QQ==,i=', 'r={nonce}x,s=QQ==,i=0', 'r={nonce}x,s=QQ==,i=-1', 'r={nonce}x,s=QQ==,i=01',
    'r={nonce}x,s=QQ==,i=100001', 'r={nonce}x,s=QQ==,i=2147483647', 'r={nonce}x,s=QQ==,i=99999999999999999999', 'r={nonce}x,s=QQ=,i=1', 'r={nonce}x,s=Q\x00Q,i=1', 'r={nonce}x,s=QQ==',
    'm=ext,r={nonce}x,s=QQ==,i=1', 'r={nonce}x,s=QQ==,i=1,x=ext', 's=QQ==,r={nonce}x,i=1', 'r={nonce}x,s=QQ==,i=1,', 'r={nonce}\x7f,s=QQ==,i=1', ',,,,', '='.repeat(1500),
    `r={nonce}${'n'.repeat(300)},s=QQ==,i=1`, `r={nonce}x,s=${'QUFB'.repeat(100)},i=1`,
  ];
  const exchange = (template: string, request = SASL): readonly Reply[] => {
    const s = scramServer(template);
    return [request, s.first, (r) => join(s.final(r), PG_STARTED), ...pgQueries];
  };
  parameters.forEach((template, i) => {
    out.push({ name: `sasl ${i} / ${template.slice(0, 40)}`, replies: () => exchange(template), ending: 'close', mayPass: false, mustPass: false, password: true });
  });
  for (const template of ['r={nonce}x,s=QQ==,i=1', `r={nonce}${'n'.repeat(200)},s=QUFB,i=20000`]) {
    out.push({ name: `valid / sasl / ${template.slice(0, 40)}`, replies: () => exchange(template), ending: 'hold', mayPass: true, mustPass: true, password: true });
  }
  const requests: readonly (readonly [string, readonly string[], Buffer])[] = [
    ['only the method with channel binding', ['SCRAM-SHA-256-PLUS'], Buffer.from([0])],
    ['no method', [], Buffer.from([0])],
    ['an unknown method', ['X'.repeat(1500)], Buffer.from([0])],
    ['another case', ['scram-sha-256'], Buffer.from([0])],
    ['300 methods', Array.from({ length: 300 }, () => 'SCRAM-SHA-256'), Buffer.from([0])],
    ['17 methods', Array.from({ length: 17 }, () => 'SCRAM-SHA-256'), Buffer.from([0])],
    ['no end of the list', ['SCRAM-SHA-256'], Buffer.alloc(0)],
    ['bytes after the list', ['SCRAM-SHA-256'], Buffer.from([0, 0x41])],
  ];
  for (const [what, mechanisms, end] of requests) {
    const request = pgMessage('R', join(int32(10), ...mechanisms.map(cstring), end));
    out.push({ name: `sasl request / ${what}`, replies: () => exchange('{nonce}server', request), ending: 'close', mayPass: false, mustPass: false, password: true });
  }
  out.push({ name: 'valid / sasl request / 16 methods', replies: () => exchange('{nonce}server', pgMessage('R', join(int32(10), ...Array.from({ length: 16 }, (_, i) => cstring(i === 9 ? 'SCRAM-SHA-256' : `M${i}`)), Buffer.from([0])))), ending: 'hold', mayPass: true, mustPass: true, password: true });
  for (let i = 0; i < 100; i += 1) {
    const noise = randomBytes(next, 1 + Math.floor(next() * 64));
    out.push(scripted(`noise ${i}`, [join(noise, PG_STARTED), ...pgQueries], { mayPass: pgMayPrecede(noise, 'login') }));
  }
  // a valid login delivered one byte at a time must still work or fail cleanly
  out.push(scripted('drip / login', [PG_STARTED], { ending: 'drip' }));
  out.push(scripted('hold / silence', [], { ending: 'hold' }));
  out.push(scripted('hold / half a header', [Buffer.from('R\0\0')], { ending: 'hold' }));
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
  for (const type of types) for (const tail of tails) bad.push([`${JSON.stringify(type)}${JSON.stringify(tail.slice(0, 24))} (${tail.length})`, Buffer.from(type + tail, 'latin1')]);
  bad.push(['deep array', Buffer.from('*1\r\n'.repeat(50_000))]);
  bad.push(['wide array', Buffer.from(`*100000\r\n${'+a\r\n'.repeat(100_000)}`)]);
  bad.push(['announced 500 MB', Buffer.concat([Buffer.from('$500000000\r\n'), Buffer.alloc(64 * 1024, 97)])]);
  bad.push(['push frames', Buffer.from('>2\r\n+invalidate\r\n+x\r\n'.repeat(1000))]);
  for (let i = 0; i < 100; i += 1) bad.push([`noise ${i}`, randomBytes(next, 1 + Math.floor(next() * 64))]);
  const out: HostileCase[] = [];
  const OK = Buffer.from('+OK\r\n');
  const PONG = Buffer.from('+PONG\r\n');
  const info = redisBulk('redis_version:7.4.1\r\n');
  for (const [name, bytes] of bad) {
    out.push(scripted(`auth / ${name}`, [bytes, PONG, info], { mayPass: redisMayReply(bytes, 'auth'), password: true }));
    out.push(scripted(`ping / ${name}`, [bytes, info], { mayPass: redisMayReply(bytes, 'ping') }));
    out.push(scripted(`info / ${name}`, [PONG, bytes], { mayPass: redisMayReply(bytes, 'info') }));
    out.push(scripted(`authenticated ping / ${name}`, [OK, bytes, info], { mayPass: redisMayReply(bytes, 'ping'), password: true }));
    out.push(scripted(`authenticated info / ${name}`, [OK, PONG, bytes], { mayPass: redisMayReply(bytes, 'info'), password: true }));
  }
  // the right reply and something behind it
  for (const junk of ['+PONG\r\n', '$-1\r\n', '\r\n', 'x', '-ERR x\r\n']) {
    for (const [command, replies] of [['auth', [OK, PONG, info]], ['ping', [OK, PONG, info]], ['info', [OK, PONG, info]]] as const) {
      const glued = replies.map((reply, i) => (i === (command === 'auth' ? 0 : command === 'ping' ? 1 : 2) ? Buffer.concat([reply, Buffer.from(junk)]) : reply));
      out.push(scripted(`more than a reply / ${command} / ${JSON.stringify(junk)}`, glued, { password: true }));
    }
  }
  // no threshold is set, so any text of INFO is enough: these are correct answers
  for (const text of ['', ':', 'redis_version', 'redis_version:\r\n', '\r\n'.repeat(100_000), 'a:'.repeat(50_000), `used_memory:${'9'.repeat(1000)}\r\nmaxmemory:1\r\n`, '\0\0\0']) {
    out.push(scripted(`info text / ${JSON.stringify(text.slice(0, 20))}`, [PONG, redisBulk(text)], { ending: 'hold', mayPass: true, mustPass: true }));
  }
  out.push(scripted('valid / with a password', [OK, PONG, info], { ending: 'hold', mayPass: true, mustPass: true, password: true }));
  out.push(scripted('hold / silence', [], { ending: 'hold' }));
  out.push(scripted('hold / half an answer to AUTH', [Buffer.from('+O')], { ending: 'hold', password: true }));
  out.push(scripted('hold / half a bulk', [PONG, Buffer.from('$100\r\nabc')], { ending: 'hold' }));
  out.push(scripted('drip / valid', [PONG, info], { ending: 'drip', mayPass: true, mustPass: true }));
  return out;
}

// ---- RabbitMQ (HTTP) ----

export function httpResponse(body: string, status = '200 OK', headers = ''): Buffer {
  return Buffer.from(`HTTP/1.1 ${status}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n${headers}\r\n${body}`);
}

// Strings whose hash in V8 has no seed and is the same in the low bits: the worst case of JSON.parse.
export function integerLike(bytes: number, after = '', before = ''): string {
  const parts: string[] = [];
  let length = 0;
  for (let i = 0; length < bytes; i += 1) {
    const part = `${before}"${100_000_000 + ((i * 65_536) % 900_000_000) + Math.floor((i * 65_536) / 900_000_000)}"${after}`;
    parts.push(part);
    length += part.length + 1;
  }
  return parts.join(',');
}

const raw = (text: string): Buffer => Buffer.from(text, 'latin1');

// Answers that are bad, unusual or hardly correct around a correct body.
function httpAnswers(body: string, next: () => number): (readonly [string, Buffer])[] {
  const length = body.length;
  const chunk = `${length.toString(16)}\r\n${body}\r\n0\r\n`;
  const bad: (readonly [string, Buffer])[] = [
    ['empty', raw('\r\n\r\n')],
    ['no status', raw('HTTP/1.1\r\n\r\n')],
    ['status 000', raw('HTTP/1.1 000 X\r\n\r\n')],
    ['status 99', raw('HTTP/1.1 99 X\r\n\r\n')],
    ['status 1000', raw('HTTP/1.1 1000 X\r\n\r\n')],
    ['http/0.9', raw(`${body}`)],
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
    ['two content-lengths', raw(`HTTP/1.1 200 OK\r\ncontent-length: 1\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['length and chunked', raw(`HTTP/1.1 200 OK\r\ncontent-length: ${length}\r\ntransfer-encoding: chunked\r\n\r\n${chunk}\r\n`)],
    ['short body', raw(`HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n${body}`)],
    ['extra body', raw(`HTTP/1.1 200 OK\r\ncontent-length: ${length}\r\n\r\n${body}HTTP/1.1 200 OK\r\n\r\n`)],
    ['bad chunk size', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n${body}\r\n0\r\n\r\n`)],
    ['huge chunk size', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nffffffffffffffffff\r\n${body}`)],
    ['negative chunk size', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n-1\r\n${body}`)],
    ['endless chunk extension', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2;${'x'.repeat(200_000)}`)],
    ['one byte chunks', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${'1\r\n \r\n'.repeat(60_000)}0\r\n\r\n`)],
    ['trailers', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${chunk}${'a: b\r\n'.repeat(5000)}\r\n`)],
    ['gzip announced', raw(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['br announced', raw(`HTTP/1.1 200 OK\r\ncontent-encoding: br, gzip, x\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['transfer gzip', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: gzip, chunked\r\n\r\n${chunk}\r\n`)],
    ['redirect', raw('HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n')],
    ['redirect loop', raw('HTTP/1.1 307 X\r\nlocation: /\r\ncontent-length: 0\r\n\r\n')],
    ['upgrade h2c', raw('HTTP/1.1 426 Upgrade Required\r\nupgrade: h2c\r\ncontent-length: 0\r\n\r\n')],
    ['keep-alive negative', raw(`HTTP/1.1 200 OK\r\nkeep-alive: timeout=-5\r\nconnection: keep-alive\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['keep-alive nan', raw(`HTTP/1.1 200 OK\r\nkeep-alive: timeout=1e999\r\nconnection: keep-alive\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['invalid utf-8', Buffer.concat([raw('HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\n'), Buffer.from([0xff, 0xfe, 0x22, 0x80])])],
    ['deep json', httpResponse('['.repeat(50_000))],
    ['deep closed json', httpResponse('['.repeat(20_000) + ']'.repeat(20_000))],
    ['wide json', httpResponse(`[${'{},'.repeat(15_000)}{}]`)],
    ['proto keys', httpResponse('[{"__proto__":{"name":"x"},"constructor":1}]')],
    ['numbers', httpResponse('[{"name":"a","messages_ready":1e400,"consumers":-0}]')],
    ['items of wrong types', httpResponse('{"items":[null,1,"a",[],{"name":{}}]}')],
    ['header constructor', raw(`HTTP/1.1 200 OK\r\nconstructor: x\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['header __proto__', raw(`HTTP/1.1 200 OK\r\n__proto__: x\r\n__proto__: y\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['header hasownproperty', raw(`HTTP/1.1 200 OK\r\nhasOwnProperty: x\r\ntoString: y\r\nvalueOf: z\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['trailer __proto__', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ntrailer: __proto__\r\n\r\n${chunk}__proto__: x\r\nconstructor: y\r\n\r\n`)],
    ['close-delimited body', raw(`HTTP/1.1 200 OK\r\n\r\n${body}`)],
    ['one byte chunks over the limit', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${'1\r\n \r\n'.repeat(200_000)}0\r\n\r\n`)],
    ['two answers', Buffer.concat([httpResponse(body), httpResponse(body)])],
    ['content-encoding twice', raw(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-encoding: identity\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['transfer-encoding twice', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ntransfer-encoding: chunked\r\n\r\n${chunk}\r\n`)],
    ['the same content-length twice', raw(`HTTP/1.1 200 OK\r\ncontent-length: ${length}\r\ncontent-length: ${length}\r\n\r\n${body}`)],
    ['no content 204', raw('HTTP/1.1 204 No Content\r\n\r\n')],
    ['no content 204 with a length', raw('HTTP/1.1 204 No Content\r\ncontent-length: 0\r\n\r\n')],
    ['another success', httpResponse(body, '203 Non-Authoritative Information')],
    ['partial content', httpResponse(body, '206 Partial Content')],
    ['not modified', raw('HTTP/1.1 304 Not Modified\r\n\r\n')],
    ['a page of html', httpResponse('<html><body>Welcome</body></html>')],
    ['an empty body', httpResponse('')],
    ['status failed', httpResponse('{"status":"failed"}')],
    ['status true', httpResponse('{"status":true}')],
    ['status in a list', httpResponse('["ok"]')],
    ['status in the prototype', httpResponse('{"__proto__":{"status":"ok"}}')],
    ['alarm of a proxy', httpResponse('Service Unavailable', '503 Service Unavailable')],
    ['alarm of the broker', httpResponse('{"status":"failed","reason":"x","alarms":[]}', '503 Service Unavailable')],
    ['a page that hides its items', httpResponse('{"items":[],"filtered_count":50,"total_count":50,"item_count":0}')],
    ['a page with more items than it says', httpResponse('{"items":[{"name":"a"}],"filtered_count":0}')],
    ['a page without counts', httpResponse('{"items":[]}')],
    ['a page with contradictory counts', httpResponse('{"items":[],"filtered_count":0,"total_count":5}')],
    ['a page that counts its items wrongly', httpResponse('{"items":[],"filtered_count":0,"total_count":0,"item_count":1}')],
    ['a queue listed twice', httpResponse('{"items":[{"name":"a"},{"name":"a"}],"filtered_count":2}')],
    ['integer-like strings', httpResponse(`{"items":[${integerLike(40_000)}],"filtered_count":0}`)],
    ['integer-like keys', httpResponse(`{${integerLike(40_000, ':0')}}`)],
    ['integer-like names', httpResponse(`{"items":[${integerLike(30_000, '}', '{"name":')}],"filtered_count":1500}`)],
    ['a bare list', httpResponse('[]')],
    ['a bare list of a queue', httpResponse('[{"name":"a","messages_ready":0,"consumers":1}]')],
    ['a list with a queue twice', httpResponse('[{"name":"a"},{"name":"a"}]')],
    ['no-break space before chunked', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: \xa0chunked\r\n\r\n${chunk}\r\n`)],
    ['no-break space after a length', raw(`HTTP/1.1 200 OK\r\ncontent-length: ${length}\xa0\r\n\r\n${body}`)],
    ['tab after chunked', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\t\r\n\r\n${chunk}\r\n`)],
    ['tabs around chunked', raw(`HTTP/1.1 200 OK\r\ntransfer-encoding:\t chunked \t\r\n\r\n${chunk}\r\n`)],
    ['not http', raw('-ERR unknown command\r\n')],
    ['tls alert', Buffer.from([0x15, 3, 1, 0, 2, 2, 40])],
  ];
  for (let i = 0; i < 100; i += 1) bad.push([`noise ${i}`, randomBytes(next, 1 + Math.floor(next() * 64))]);
  const valid = `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n${chunk}\r\n`;
  for (let cut = 1; cut < valid.length; cut += 2) bad.push([`cut at ${cut}`, raw(valid.slice(0, cut))]);
  for (let i = 0; i < 200; i += 1) {
    const bytes = raw(valid);
    const at = Math.floor(next() * bytes.length);
    bytes[at] = Math.floor(next() * 256);
    bad.push([`flip ${i}`, bytes]);
  }
  return bad;
}

export function rabbitCases(seed: number): HostileCase[] {
  const next = prng(seed);
  const ok = httpResponse('{"status":"ok"}');
  const page = '{"filtered_count":1,"item_count":1,"items":[{"consumers":1,"messages_ready":0,"name":"a"}],"page":1,"page_count":1,"page_size":101,"total_count":1}';
  const empty = '{"filtered_count":0,"item_count":0,"items":[],"page":1,"page_count":0,"page_size":101,"total_count":0}';
  const out: HostileCase[] = [];
  for (const [name, bytes] of httpAnswers('{"status":"ok"}', next)) {
    out.push(scripted(`health / ${name}`, [bytes, httpResponse(page)], { mayPass: rabbitMayAnswer(bytes, 'health') }));
  }
  for (const [name, bytes] of httpAnswers(page, next)) {
    out.push(scripted(`queues / ${name}`, [ok, bytes], { mayPass: rabbitMayAnswer(bytes, 'queues') }));
  }
  for (const body of [page, empty]) out.push(scripted(`valid / ${body.slice(0, 22)}`, [ok, httpResponse(body)], { mayPass: true, mustPass: true }));
  out.push(scripted('valid / blanks around chunked', [ok, raw(`HTTP/1.1 200 OK\r\ntransfer-encoding: \t chunked  \r\n\r\n${empty.length.toString(16)}\r\n${empty}\r\n0\r\n\r\n`)], { mayPass: true, mustPass: true }));
  out.push(scripted('hold / silence', [], { ending: 'hold' }));
  out.push(scripted('hold / half a head', [raw('HTTP/1.1 200 OK\r\n')], { ending: 'hold' }));
  out.push(scripted('hold / half a body', [raw('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n[')], { ending: 'hold' }));
  out.push(scripted('drip / valid', [ok, httpResponse(page)], { ending: 'drip', mayPass: true, mustPass: true }));
  return out;
}
