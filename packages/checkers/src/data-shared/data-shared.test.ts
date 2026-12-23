import { X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { CONFIGS, MAX_SECRET_VALUE_BYTES } from '@dozor/contracts/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approveTarget,
  caSecretState,
  bareHost,
  ByteQueue,
  CheckFailure,
  classifyConnectError,
  classifyTlsError,
  DeadlineError,
  elapsedMs,
  GuardedStream,
  GuardError,
  leakForms,
  leaks,
  loginSecret,
  openTcp,
  parsePostgres,
  parseRabbitmq,
  parseRedis,
  secretState,
  secureContext,
  SocketScope,
  SHARED_CODE_SUBJECTS,
  SHARED_NOT_A_VERDICT,
  startDeadline,
  startTls,
  verifyIdentity,
  versionNumber,
  type Guard,
} from './index.ts';
import { POSTGRES_CODE_SUBJECTS, POSTGRES_NOT_A_VERDICT } from '../postgres/index.ts';
import { RABBIT_CODE_SUBJECTS, RABBIT_NOT_A_VERDICT } from '../rabbitmq/index.ts';
import { REDIS_CODE_SUBJECTS, REDIS_NOT_A_VERDICT } from '../redis/index.ts';
import { brokenCaSecrets } from './testing/broken-ca.ts';
import { contractSample } from './testing/contract-samples.ts';
import { rawServer } from './testing/harness.ts';
import { createAuthority, testPki, type Subject } from './testing/pki.ts';

describe('contract', () => {
  const parsers = { postgres: parsePostgres, redis: parseRedis, rabbitmq: parseRabbitmq } as const;
  const kinds = ['postgres', 'redis', 'rabbitmq'] as const;

  it.each(kinds)('accepts the sample the contract tests itself with: %s', (kind) => {
    const sample = contractSample(kind);
    expect(parsers[kind](sample)).toEqual({ ok: true, value: sample });
    // and it really is what the contract accepts
    expect(CONFIGS[kind]('req').safeParse(sample).success).toBe(true);
  });

  // The keys each checker reads. A key added to or removed from the contract must be looked at in the checker.
  it('knows exactly the keys of the contract', () => {
    expect(Object.keys(CONFIGS.postgres('req').shape).sort()).toEqual(['ca', 'db', 'host', 'password', 'port', 'reject_unauthorized', 'ssl', 'user']);
    expect(Object.keys(CONFIGS.redis('req').shape).sort()).toEqual(['ca', 'host', 'max_mem_pct', 'min_hit_rate', 'password', 'port', 'reject_unauthorized', 'tls', 'username']);
    expect(Object.keys(CONFIGS.rabbitmq('req').shape).sort()).toEqual(['auth', 'ca', 'max_ready', 'mgmt_url', 'no_consumers_s', 'queues', 'reject_unauthorized', 'vhost']);
  });

  it.each(kinds)('refuses an unknown key without repeating it: %s', (kind) => {
    const parsed = parsers[kind]({ ...contractSample(kind), 'hunter2-typed-here': 1 });
    expect(parsed).toEqual({ ok: false, field: 'config', reason: 'unrecognized_keys' });
  });

  it.each(kinds)('refuses a value that is not a config: %s', (kind) => {
    for (const bad of [null, undefined, 1, 'x', [], true, Symbol('x'), () => 1]) expect(parsers[kind](bad).ok).toBe(false);
  });

  it('names the field and never the value', () => {
    expect(parsePostgres({ ...contractSample('postgres'), password: 'plain-text-password' })).toEqual({ ok: false, field: 'password', reason: 'invalid_type' });
    expect(parseRedis({ ...contractSample('redis'), min_hit_rate: 101 })).toEqual({ ok: false, field: 'min_hit_rate', reason: 'too_big' });
  });

  it('applies the documented defaults of rabbitmq and no others', () => {
    expect(parseRabbitmq({ mgmt_url: 'http://mq:15672', auth: { secret: 'a' }, vhost: '/' })).toEqual({
      ok: true,
      value: { mgmt_url: 'http://mq:15672', auth: { secret: 'a' }, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120, reject_unauthorized: true },
    });
    expect(parseRedis({ host: 'r', port: 1, tls: false })).toEqual({ ok: true, value: { host: 'r', port: 1, tls: false, reject_unauthorized: true } });
  });
});

describe('secrets', () => {
  it('a CA secret is one or more certificates and nothing else', () => {
    const pki = testPki();
    for (const good of [pki.ca, `${pki.ca}${pki.otherCa}`, `\n  ${pki.ca}\n\n${pki.otherCa}  \n`, pki.ca.replaceAll('\n', '\r\n')]) expect(caSecretState(good)).toBe('ok');
    for (const [name, bad] of brokenCaSecrets()) expect(caSecretState(bad), name).toBe('secret_invalid');
    for (const missing of [undefined, null, '']) expect(caSecretState(missing)).toBe('secret_missing');
    for (const wrong of [5, {}, 'x'.repeat(65_537)]) expect(caSecretState(wrong)).toBe('secret_invalid');
  });

  it('reads a login secret as the contract stores it: username:password, split at the first colon', () => {
    expect(loginSecret('monitor:p:a:ss')).toEqual({ state: 'ok', username: 'monitor', password: 'p:a:ss' });
    expect(loginSecret('монитор:€')).toEqual({ state: 'ok', username: 'монитор', password: '€' });
    for (const missing of [undefined, null, '']) expect(loginSecret(missing)).toEqual({ state: 'secret_missing' });
    for (const bad of ['monitor', ':x', 'monitor:', 'a\u0001b:x', 'a\u0000:b', 5, {}, `a:${'x'.repeat(65_536)}`]) expect(loginSecret(bad), JSON.stringify(bad).slice(0, 20)).toEqual({ state: 'secret_invalid' });
  });

  it('follows the bounds of the contract: 1..65536 bytes', () => {
    expect(secretState('x')).toBe('ok');
    expect(secretState('x'.repeat(MAX_SECRET_VALUE_BYTES))).toBe('ok');
    expect(secretState('x'.repeat(MAX_SECRET_VALUE_BYTES + 1))).toBe('secret_invalid');
    expect(secretState('я'.repeat(MAX_SECRET_VALUE_BYTES / 2 + 1))).toBe('secret_invalid');
    expect(secretState('\ud800')).toBe('secret_invalid');
    for (const missing of [undefined, null, '']) expect(secretState(missing)).toBe('secret_missing');
    for (const wrong of [5, {}, ['x'], true]) expect(secretState(wrong)).toBe('secret_invalid');
  });

  it('recognises a secret in every form a server could send it back', () => {
    const forms = leakForms(['P@ss/wörd 1', undefined, '']);
    for (const text of ['P@ss/wörd 1', 'x-p@SS/WÖRD 1-y', Buffer.from('P@ss/wörd 1').toString('base64'), Buffer.from('P@ss/wörd 1').toString('hex'), encodeURIComponent('P@ss/wörd 1'), '1 dröw/ss@P']) {
      expect(leaks(text, forms), text).toBe(true);
    }
    // padding, + and / make the two base64 alphabets differ
    const odd = leakForms(['~~~???>>>1']);
    expect(Buffer.from('~~~???>>>1').toString('base64')).not.toBe(Buffer.from('~~~???>>>1').toString('base64url'));
    for (const encoding of ['base64', 'base64url'] as const) expect(leaks(`x${Buffer.from('~~~???>>>1').toString(encoding)}`, odd)).toBe(true);
    expect(leaks('orders.new', forms)).toBe(false);
    expect(leaks('anything', leakForms([undefined, '']))).toBe(false);
  });

  it('takes nothing but a version number out of a version', () => {
    const forms = leakForms(['hunter2']);
    expect(versionNumber('16.4 (Debian 16.4-1.pgdg120+1)', forms)).toBe('16.4');
    expect(versionNumber('17beta1', forms)).toBe('17');
    expect(versionNumber('7.4.1', forms)).toBe('7.4.1');
    for (const bad of ['', 'v7', 'hunter2', '7.4 hunter2', '1.2.3.4.5', '123456', '1..2', ' 7', '7.'.repeat(300), 7, null, undefined]) expect(versionNumber(bad, forms), String(bad)).toBeNull();
    expect(versionNumber('12.34', leakForms(['12.34']))).toBeNull();
  });
});

describe('deadline', () => {
  it('reports the first reason only and stops its timer', async () => {
    const controller = new AbortController();
    const deadline = startDeadline(20, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect(deadline.reason()).toBe('timeout');
    await expect(deadline.race(Promise.resolve(1))).rejects.toMatchObject({ why: 'timeout' });
    deadline.dispose();
    const quiet = startDeadline(20, undefined);
    quiet.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(quiet.reason()).toBeNull();
  });

  it('passes results and errors through and ignores what comes late', async () => {
    const deadline = startDeadline(5000, undefined);
    await expect(deadline.race(Promise.resolve(7))).resolves.toBe(7);
    await expect(deadline.race(Promise.reject(new TypeError('x')))).rejects.toBeInstanceOf(TypeError);
    // not an Error: no text of unknown origin
    const odd: Promise<never> = new Promise((_resolve, reject) => {
      const rejectWith: (reason: unknown) => void = reject;
      rejectWith('secret text');
    });
    await expect(deadline.race(odd)).rejects.toThrow('unknown failure');
    deadline.dispose();
    const aborted = startDeadline(5000, AbortSignal.abort());
    // a rejection nobody waits for must not become an unhandled one
    await expect(aborted.race(Promise.reject(new Error('late')))).rejects.toBeInstanceOf(DeadlineError);
    aborted.dispose();
  });

  it('measures latency without NaN, negative or unbounded values', () => {
    expect(elapsedMs({ now: () => 130.4 }, 100)).toBe(30);
    for (const now of [Number.NaN, 50, Number.POSITIVE_INFINITY]) expect(elapsedMs({ now: () => now }, 100)).toBe(0);
    expect(elapsedMs({ now: () => 1e12 }, 0)).toBe(600_000);
    expect(elapsedMs({ now: () => 5 }, Number.NaN)).toBe(0);
  });

  it('refuses every decision that is not an approved IP address', async () => {
    const deadline = startDeadline(5000, undefined);
    const ask = (decision: unknown): Promise<string> =>
      approveTarget({ host: 'h', port: 1 }, () => Promise.resolve(decision as never), deadline);
    await expect(ask({ ok: true, address: '::1' })).resolves.toBe('::1');
    for (const bad of [{ ok: 1, address: '127.0.0.1' }, { ok: 'yes' }, {}, { ok: true }, { ok: true, address: 5 }, { ok: true, address: 'host' }]) {
      await expect(ask(bad)).rejects.toBeInstanceOf(CheckFailure);
    }
    await expect(ask(null)).rejects.toBeInstanceOf(Error);
    deadline.dispose();
  });
});

describe('ByteQueue', () => {
  it('keeps the order and the bytes whatever the sizes are', () => {
    const queue = new ByteQueue();
    const all: number[] = [];
    const out: number[] = [];
    for (let i = 0; i < 2000; i += 1) {
      const chunk = Buffer.from(Array.from({ length: (i * 7) % 41 }, (_, j) => (i + j) % 256));
      all.push(...chunk);
      queue.append(chunk);
      if (i % 3 === 0) out.push(...queue.take(Math.floor(queue.length / 2)));
    }
    out.push(...queue.take(queue.length));
    expect(Buffer.from(out).equals(Buffer.from(all))).toBe(true);
    expect(queue.length).toBe(0);
  });

  it('takes a megabyte of single bytes in linear time', () => {
    const queue = new ByteQueue();
    const byte = Buffer.from('x');
    const started = performance.now();
    for (let i = 0; i < 1024 * 1024; i += 1) queue.append(byte);
    expect(queue.length).toBe(1024 * 1024);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('returns a copy, not a view that a later append can change', () => {
    const queue = new ByteQueue();
    queue.append(Buffer.from('abcdef'));
    const taken = queue.take(3);
    queue.append(Buffer.from('ghijkl'));
    expect(taken.toString()).toBe('abc');
    expect(queue.peek().toString()).toBe('defghijkl');
  });
});

describe('GuardedStream', () => {
  const pass: Guard = { incoming: (chunk) => [chunk], outgoing: (chunk) => chunk };
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('catches an exception of the driver that reads from it', async () => {
    const inner = new Socket();
    const stream = new GuardedStream(inner, pass);
    stream.on('data', () => {
      throw new Error('the parser of the driver');
    });
    stream.start();
    inner.emit('data', Buffer.from('x'));
    await tick();
    expect(stream.violation).toBe('bad_response');
    expect(stream.destroyed).toBe(true);
    expect(inner.destroyed).toBe(true);
  });

  it('delivers nothing after a violation, also not the rest of the same chunk', async () => {
    const inner = new Socket();
    const seen: string[] = [];
    const guard: Guard = {
      incoming: (chunk) => {
        if (chunk.toString() === 'bad') throw new GuardError('response_too_large');
        return [...chunk].map((byte) => Buffer.from([byte]));
      },
      outgoing: (chunk) => chunk,
    };
    const stream = new GuardedStream(inner, guard);
    stream.on('data', (piece: Buffer) => {
      seen.push(piece.toString());
      if (seen.length === 2) stream.destroy();
    });
    stream.start();
    inner.emit('data', Buffer.from('abc'));
    expect(seen).toEqual(['a', 'b']);
    const second = new GuardedStream(inner, guard);
    second.start();
    inner.emit('data', Buffer.from('bad'));
    inner.emit('data', Buffer.from('abc'));
    await tick();
    expect(second.violation).toBe('response_too_large');
    expect(seen).toEqual(['a', 'b']);
  });

  it('ends when the socket it wraps was already closed', async () => {
    const inner = new Socket();
    inner.destroy();
    await tick();
    const stream = new GuardedStream(inner, pass);
    const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    await closed;
    expect(stream.destroyed).toBe(true);
  });

  it('refuses outgoing bytes the guard does not know', async () => {
    const inner = new Socket();
    const stream = new GuardedStream(inner, {
      incoming: () => [],
      outgoing: () => {
        throw new GuardError('bad_response');
      },
    });
    Object.defineProperty(inner, 'writable', { value: true });
    stream.write('DROP TABLE users');
    await tick();
    expect(stream.violation).toBe('bad_response');
    expect(inner.bytesWritten).toBe(0);
  });
});

describe('TLS', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  async function handshake(subject: Subject | 'selfless', host: string, over: { readonly verify?: boolean; readonly ca?: string | null; readonly min?: 'TLSv1.2' | 'TLSv1.3'; readonly max?: 'TLSv1.2' } = {}): Promise<{ code: string; protocol: string | null; sni: string | false | undefined }> {
    const pki = testPki();
    const identity = subject === 'selfless' ? pki.server : pki.authority.issue(subject);
    let sni: string | false | undefined;
    const server = createTlsServer({ cert: identity.certPem, key: identity.keyPem, ...(over.max !== undefined ? { maxVersion: over.max } : {}) }, (socket: TLSSocket) => {
      sni = socket.servername ?? undefined;
      socket.on('error', () => undefined);
    });
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const deadline = startDeadline(5000, undefined);
    const scope = new SocketScope();
    try {
      const settings = { host, verify: over.verify ?? true, minVersion: over.min ?? 'TLSv1.2', ca: over.ca === undefined ? pki.ca : over.ca } as const;
      const context = secureContext(settings);
      if (context === null) return { code: 'no_context', protocol: null, sni };
      const tcp = await openTcp(scope, '127.0.0.1', address.port, deadline);
      const secure = await startTls(scope, tcp, context, settings, deadline);
      const protocol = secure.getProtocol();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { code: 'ok', protocol, sni };
    } catch (error) {
      return { code: error instanceof CheckFailure ? error.code : 'exception', protocol: null, sni };
    } finally {
      deadline.dispose();
      scope.destroyAll();
      expect(scope.allDestroyed).toBe(true);
    }
  }

  it('the test certificates are what they claim to be', () => {
    const pki = testPki();
    const cert = new X509Certificate(pki.server.certPem);
    const ca = new X509Certificate(pki.ca);
    expect(ca.ca).toBe(true);
    expect(cert.ca).toBe(false);
    expect(cert.checkIssued(ca)).toBe(true);
    expect(cert.verify(ca.publicKey)).toBe(true);
    expect(cert.verify(new X509Certificate(pki.otherCa).publicKey)).toBe(false);
    expect(cert.checkHost('localhost')).toBe('localhost');
    expect(cert.checkIP('127.0.0.1')).toBe('127.0.0.1');
    // generated anew, never loaded: two authorities have different keys
    expect(createAuthority().certPem).not.toBe(createAuthority().certPem);
  });

  it('verifies the chain and the name or address of the config', async () => {
    const named: Subject = { name: 'db.example', dns: ['db.example', '*.wild.example'], ips: ['192.0.2.7'] };
    expect(await handshake(named, 'db.example')).toEqual({ code: 'ok', protocol: 'TLSv1.3', sni: 'db.example' });
    expect((await handshake(named, 'db.example.')).code).toBe('ok');
    expect((await handshake(named, 'a.wild.example')).code).toBe('ok');
    // no SNI for an address, and the address must be in the certificate
    expect(await handshake(named, '192.0.2.7')).toMatchObject({ code: 'ok', sni: false });
    expect((await handshake(named, '127.0.0.1')).code).toBe('tls_verify_failed');
    expect((await handshake(named, 'localhost')).code).toBe('tls_verify_failed');
    expect((await handshake(named, 'a.b.wild.example')).code).toBe('tls_verify_failed');
  });

  it('refuses another authority, the system roots, expired and not yet valid certificates', async () => {
    const day = 24 * 60 * 60_000;
    expect((await handshake('selfless', 'localhost', { ca: testPki().otherCa })).code).toBe('tls_verify_failed');
    expect((await handshake('selfless', 'localhost', { ca: null })).code).toBe('tls_verify_failed');
    expect((await handshake({ name: 'localhost', dns: ['localhost'], notBefore: new Date(Date.now() - 3 * day), notAfter: new Date(Date.now() - day) }, 'localhost')).code).toBe('tls_verify_failed');
    expect((await handshake({ name: 'localhost', dns: ['localhost'], notBefore: new Date(Date.now() + day), notAfter: new Date(Date.now() + 2 * day) }, 'localhost')).code).toBe('tls_verify_failed');
    expect((await handshake('selfless', 'localhost', { ca: 'not a certificate' })).code).not.toBe('ok');
    expect((await handshake('selfless', 'localhost', { ca: 'not a certificate', verify: false })).code).not.toBe('exception');
  });

  it('skips the verification only when told to, whatever the environment says', async () => {
    expect((await handshake('selfless', 'wrong.example', { verify: false, ca: null })).code).toBe('ok');
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    expect((await handshake('selfless', 'wrong.example')).code).toBe('tls_verify_failed');
    vi.unstubAllEnvs();
  });

  it('honours the lowest version', async () => {
    expect(await handshake('selfless', 'localhost', { max: 'TLSv1.2' })).toMatchObject({ code: 'ok', protocol: 'TLSv1.2' });
    expect((await handshake('selfless', 'localhost', { max: 'TLSv1.2', min: 'TLSv1.3' })).code).toBe('tls_failed');
  });

  it('survives certificates with malformed or absurd names', async () => {
    const raw = (tag: number, body: Buffer): Buffer => (body.length < 128 ? Buffer.concat([Buffer.from([tag, body.length]), body]) : Buffer.concat([Buffer.from([tag, 0x82, body.length >> 8, body.length & 255]), body]));
    const shapes: readonly (readonly Buffer[])[] = [
      [raw(0x82, Buffer.alloc(0))],
      [raw(0x82, Buffer.from('a\0localhost'))],
      [raw(0x82, Buffer.from('a", DNS:localhost, "b'))],
      [raw(0x82, Buffer.from('"'))],
      [raw(0x82, Buffer.from([0xff, 0xfe, 0x22, 0x5c]))],
      [raw(0x87, Buffer.from([1, 2, 3, 4, 5]))],
      [raw(0x87, Buffer.alloc(0))],
      [raw(0x86, Buffer.from('http://"\\'))],
      [raw(0xa4, raw(0x30, Buffer.alloc(0)))],
      [raw(0xa0, Buffer.concat([raw(0x06, Buffer.from([1, 2, 3])), raw(0xa0, raw(0x0c, Buffer.from('x')))]))],
      [raw(0x88, Buffer.from([0x2a, 0x03]))],
      Array.from({ length: 800 }, (_, i) => raw(0x82, Buffer.from(`host-${i}.example`))),
    ];
    for (const rawAltNames of shapes) {
      for (const host of ['localhost', '127.0.0.1']) {
        const { code } = await handshake({ name: 'x', rawAltNames }, host);
        expect(['tls_verify_failed', 'tls_failed']).toContain(code);
      }
    }
  });

  it('an exception while the certificate is read is a certificate that does not verify, not an uncaught exception', async () => {
    const { TLSSocket } = await import('node:tls');
    vi.spyOn(TLSSocket.prototype, 'getPeerCertificate').mockImplementation(() => {
      throw new Error('unparsable certificate');
    });
    expect((await handshake('selfless', 'localhost')).code).toBe('tls_verify_failed');
    const cyclic: { subjectaltname: string } = { subjectaltname: 'DNS:"' };
    expect(verifyIdentity('localhost', cyclic as never)).toBeInstanceOf(Error);
  });

  it('a handshake on a socket that is already closed fails at once', async () => {
    const server = await rawServer(() => undefined);
    closers.push(() => server.close());
    const deadline = startDeadline(5000, undefined);
    const scope = new SocketScope();
    const tcp = await openTcp(scope, '127.0.0.1', server.port, deadline);
    tcp.destroy();
    const settings = { host: 'localhost', verify: true, minVersion: 'TLSv1.2', ca: null } as const;
    const context = secureContext(settings);
    if (context === null) throw new Error('no context');
    const started = performance.now();
    await expect(startTls(scope, tcp, context, settings, deadline)).rejects.toMatchObject({ code: 'tls_failed' });
    expect(performance.now() - started).toBeLessThan(500);
    deadline.dispose();
    scope.destroyAll();
  });

  it('tells a certificate problem from a protocol problem', () => {
    for (const code of ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) expect(classifyTlsError({ code })).toBe('tls_verify_failed');
    for (const error of [{ code: 'ERR_SSL_WRONG_VERSION_NUMBER' }, { code: 'ECONNRESET' }, new Error('CERT'), null, 'x', { code: 5 }]) expect(classifyTlsError(error)).toBe('tls_failed');
    expect(classifyConnectError({ code: 'ECONNREFUSED' })).toBe('connect_refused');
    for (const error of [{ code: 'EHOSTUNREACH' }, null, 'x']) expect(classifyConnectError(error)).toBe('connect_failed');
  });

  it('strips brackets and the root dot of a host', () => {
    expect(bareHost('db.example.')).toBe('db.example');
    expect(bareHost('[::1]')).toBe('::1');
    expect(bareHost('db')).toBe('db');
  });
});

describe('codes that do not judge the target', () => {
  const shared = {
    target: ['timeout', 'connect_refused', 'connect_failed', 'tls_failed', 'tls_verify_failed', 'bad_response', 'dial_failed', 'dial_timeout'],
    own_limit: [],
    agent: ['options_invalid', 'timeout_invalid', 'network_denied', 'address_invalid', 'aborted'],
    configuration: ['config_invalid', 'secret_missing', 'secret_invalid'],
    policy: [],
  };
  const own = {
    shared: { subjects: SHARED_CODE_SUBJECTS, set: SHARED_NOT_A_VERDICT, target: [], own_limit: [], agent: [], policy: [] },
    postgres: {
      subjects: POSTGRES_CODE_SUBJECTS,
      set: POSTGRES_NOT_A_VERDICT,
      target: ['tls_unsupported', 'auth_failed', 'database_not_found', 'too_many_connections', 'unavailable', 'statement_timeout', 'query_failed', 'response_too_large'],
      own_limit: ['auth_too_costly', 'auth_unsupported'],
      agent: [],
      policy: [],
    },
    redis: {
      subjects: REDIS_CODE_SUBJECTS,
      set: REDIS_NOT_A_VERDICT,
      target: ['auth_failed', 'auth_required', 'auth_not_configured', 'acl_denied', 'too_many_connections', 'protected_mode', 'unavailable', 'command_failed', 'hit_rate_low', 'memory_high', 'response_too_large'],
      own_limit: [],
      agent: [],
      policy: ['no_traffic', 'memory_unlimited'],
    },
    rabbitmq: {
      subjects: RABBIT_CODE_SUBJECTS,
      set: RABBIT_NOT_A_VERDICT,
      target: ['auth_failed', 'forbidden', 'http_error', 'vhost_not_found', 'node_unhealthy', 'ready_exceeded', 'no_consumers', 'response_too_large'],
      own_limit: ['queue_list_too_large', 'too_many_queues'],
      agent: ['limits_invalid', 'clock_invalid'],
      policy: ['stats_missing'],
    },
  } as const;

  it.each(Object.entries(own))('%s: every code has exactly one subject, and the set holds all that are not the target', (_name, entry) => {
    const expected: Record<string, string> = {};
    for (const [subject, codes] of Object.entries(shared)) for (const code of codes) expected[code] = subject;
    for (const subject of ['target', 'own_limit', 'agent', 'policy'] as const) for (const code of entry[subject]) expected[code] = subject;
    expect(entry.subjects).toEqual(expected);
    const outside: ReadonlySet<string> = entry.set;
    expect([...outside].sort()).toEqual(Object.keys(expected).filter((code) => expected[code] !== 'target').sort());
  });

  // Q-59, owner 2026-12-23 (T-422): a denial of the target (401, 403, refused or missing credentials, no rights for the
  // commands of the check) is a failure that alerts, never a code outside the verdict.
  it.each([
    ['postgres', POSTGRES_CODE_SUBJECTS, POSTGRES_NOT_A_VERDICT, ['auth_failed']],
    ['redis', REDIS_CODE_SUBJECTS, REDIS_NOT_A_VERDICT, ['auth_failed', 'auth_required', 'auth_not_configured', 'acl_denied']],
    ['rabbitmq', RABBIT_CODE_SUBJECTS, RABBIT_NOT_A_VERDICT, ['auth_failed', 'forbidden']],
  ] as const)('%s: a denial judges the target', (_name, subjects, set, codes) => {
    const table: Readonly<Record<string, string>> = subjects;
    const outside: ReadonlySet<string> = set;
    for (const code of codes) {
      expect(table[code], code).toBe('target');
      expect(outside.has(code), code).toBe(false);
    }
  });

  it('every code that appears in the sources is classified', () => {
    const tables = { postgres: POSTGRES_CODE_SUBJECTS, redis: REDIS_CODE_SUBJECTS, rabbitmq: RABBIT_CODE_SUBJECTS } as const;
    for (const [name, table] of Object.entries(tables)) {
      const source = readFileSync(new URL(`../${name}/${name}.ts`, import.meta.url), 'utf8');
      const used = [...source.matchAll(/(?:Failure|invalid|done)\('([a-z_]+)'/g), ...source.matchAll(/return '([a-z]+(?:_[a-z]+)+)';/g)]
        .map((match) => match[1] ?? '')
        // a state of the hit rate, not a code
        .filter((word) => word !== 'no_baseline');
      expect(used.length, name).toBeGreaterThan(5);
      expect(used.filter((code) => !Object.hasOwn(table, code)), name).toEqual([]);
    }
  });
});

describe('sources', () => {
  it('hold no private key and no certificate', () => {
    const root = new URL('../', import.meta.url);
    const files = ['postgres', 'redis', 'rabbitmq', 'data-shared', 'data-shared/testing'].flatMap((dir) =>
      readdirSync(new URL(`${dir}/`, root), { withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [new URL(`${dir}/${entry.name}`, root)] : [])),
    );
    expect(files.length).toBeGreaterThan(15);
    const pattern = new RegExp(['-----BEGIN', '(?:[A-Z ]*PRIVATE KEY|CERTIFICATE)'].join(' '));
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(pattern.test(text), file.pathname).toBe(false);
      // a base64 blob without its armour
      expect(/[A-Za-z0-9+/]{120,}/.test(text), file.pathname).toBe(false);
    }
  });
});
