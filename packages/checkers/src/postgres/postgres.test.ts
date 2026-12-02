import { AgentToServer } from '@dozor/contracts/agent-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckClock, Dial } from '../data-shared/index.ts';
import { contractSample } from '../data-shared/testing/contract-samples.ts';
import { cstring, int16, int32, PG_STARTED, pgMessage } from '../data-shared/testing/hostile-cases.ts';
import { rawServer, runChild, settled } from '../data-shared/testing/harness.ts';
import { POSTGRES_OPTIONS } from '../data-shared/testing/options.ts';
import { brokenCaSecrets } from '../data-shared/testing/broken-ca.ts';
import { testPki } from '../data-shared/testing/pki.ts';
import { startFakePg, type FakePg, type FakePgOptions } from './fake-pg.ts';
import { classifySqlState, POSTGRES_CODE_SUBJECTS, POSTGRES_NOT_A_VERDICT, runPostgres, type PostgresResult, type PostgresSecrets } from './index.ts';
import { PgGuard, startupMessage } from './pg-guard.ts';
import type { RunOptions } from '../data-shared/index.ts';

const PASSWORD = 'p@ss-Sup3rSecret!';
const secrets: PostgresSecrets = { password: PASSWORD };
const loopback: Dial = () => Promise.resolve({ ok: true, address: '127.0.0.1' });

let tick = 0;
const clock: CheckClock = { now: () => (tick += 7) };

function opts(extra: Partial<RunOptions> = {}): RunOptions {
  return { ...POSTGRES_OPTIONS, clock, dial: loopback, timeoutMs: 5000, ...extra };
}

function cfg(port: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { host: '127.0.0.1', port, db: 'app', user: 'dozor', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true, ...extra };
}

const closers: (() => Promise<void>)[] = [];
async function fake(options: FakePgOptions = {}): Promise<FakePg> {
  const s = await startFakePg(options);
  closers.push(() => s.close());
  return s;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(closers.splice(0).map((close) => close()));
});

const STATEMENTS = ['BEGIN TRANSACTION READ ONLY', 'SET LOCAL statement_timeout = 5000', 'SELECT 1', 'SHOW server_version', 'ROLLBACK'];

describe('postgres checker', () => {
  it('runs SELECT 1 in a read-only transaction, nothing else, and says goodbye', async () => {
    const s = await fake({ serverVersion: '16.4 (Debian 16.4-1.pgdg120+1)' });
    const r = await runPostgres(cfg(s.port), secrets, opts());
    expect(r).toEqual({ ok: true, latency_ms: 7, error: null, payload: { server_version: '16.4', ssl: false, tls_version: null, tls_verified: null, read_only: true } });
    expect(s.queries).toEqual(STATEMENTS);
    await settled(() => s.open() === 0);
    expect(s.open()).toBe(0);
    expect(s.terminated()).toBe(true);
  });

  it('runs with the sample of the contract (TLS, CA, name of the config)', async () => {
    const pki = testPki();
    const s = await fake({ tls: true, password: PASSWORD, identity: pki.authority.issue({ name: 'db', dns: ['db'] }) });
    const r = await runPostgres({ ...contractSample('postgres'), port: s.port }, { password: PASSWORD, ca: pki.ca }, opts());
    expect(r.error).toBeNull();
    expect(r.payload).toEqual({ server_version: '16.4', ssl: true, tls_version: 'TLSv1.3', tls_verified: true, read_only: true });
  });

  it('gives a result the contract accepts as it is stored', async () => {
    const s = await fake();
    const good = await runPostgres(cfg(s.port), secrets, opts());
    const bad = await runPostgres(cfg(1), secrets, opts());
    const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
    for (const r of [good, bad]) {
      // the contract has one text for the error: here the code (the wording is an open question)
      const message = { type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: r.error?.code ?? null, payload: r.payload };
      expect(AgentToServer.safeParse(message).success).toBe(true);
    }
  });

  describe('authentication', () => {
    it.each(['cleartext', 'scram'] as const)('%s: accepts the right password, refuses a wrong one, shows neither', async (auth) => {
      const s = await fake({ password: PASSWORD, auth });
      const good = await runPostgres(cfg(s.port), secrets, opts());
      expect(good.error).toBeNull();
      const bad = await runPostgres(cfg(s.port), { password: 'wrong-secret-value' }, opts());
      expect(bad.error).toEqual({ code: 'auth_failed', params: {} });
      for (const r of [good, bad]) for (const text of [PASSWORD, 'wrong-secret-value']) expect(JSON.stringify(r)).not.toContain(text);
    });

    it('refuses a server that does not prove that it knows the password', async () => {
      const wrong = await fake({ password: PASSWORD, auth: 'scram-wrong-signature' });
      expect((await runPostgres(cfg(wrong.port), secrets, opts())).error?.code).toBe('auth_failed');
      expect(wrong.queries).toEqual([]);
      const unproven = await fake({ password: PASSWORD, auth: 'scram-unproven' });
      expect((await runPostgres(cfg(unproven.port), secrets, opts())).error?.code).toBe('bad_response');
      expect(unproven.queries).toEqual([]);
    });

    it('does not compute a SCRAM count above the cap (it could not be interrupted)', async () => {
      const s = await fake({ password: PASSWORD, auth: 'scram', iterations: 100_001 });
      expect((await runPostgres(cfg(s.port), secrets, opts())).error?.code).toBe('auth_too_costly');
    });

    it('names a method it does not speak', async () => {
      const s = await rawServer((socket) => socket.once('data', () => socket.write(pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-512'), Buffer.from([0])])))));
      closers.push(() => s.close());
      expect((await runPostgres(cfg(s.port), secrets, opts())).error?.code).toBe('auth_unsupported');
    });

    it('needs the secrets the config refers to', async () => {
      const ask = async (given: PostgresSecrets, extra: Record<string, unknown> = {}): Promise<PostgresResult['error']> => (await runPostgres(cfg(1, extra), given, opts())).error;
      expect(await ask({})).toEqual({ code: 'secret_missing', params: { field: 'password' } });
      expect(await ask({ password: '' })).toEqual({ code: 'secret_missing', params: { field: 'password' } });
      expect(await ask({ password: 'a\0b' })).toEqual({ code: 'secret_invalid', params: { field: 'password' } });
      expect(await ask({ password: 'x'.repeat(65_537) })).toEqual({ code: 'secret_invalid', params: { field: 'password' } });
      expect(await ask(secrets, { ssl: true, ca: { secret: 'c' } })).toEqual({ code: 'secret_missing', params: { field: 'ca' } });
    });
  });

  describe('the process environment is not read', () => {
    const agentOwn = 'agent-own-password';
    const environment = {
      PGPASSWORD: agentOwn,
      PGOPTIONS: '-c search_path=agent',
      PGREPLICATION: 'database',
      PGUSER: 'agent-user',
      PGDATABASE: 'agent-db',
      PGHOST: '192.0.2.1',
      PGPORT: '1',
      PGAPPNAME: 'agent-app',
      PGSSLMODE: 'require',
      PGCLIENT_ENCODING: 'LATIN1',
      PGSSLNEGOTIATION: 'direct',
      PGPASSFILE: '/nonexistent',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    };

    it('sends exactly the parameters of the config', async () => {
      const s = await fake({ password: PASSWORD });
      for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
      const r = await runPostgres(cfg(s.port), secrets, opts());
      expect(r.error).toBeNull();
      expect(s.startup()).toEqual(['user', 'dozor', 'database', 'app', 'client_encoding', 'UTF8', 'application_name', 'dozor-check', '', '']);
    });

    it('never falls back to a password of the agent', async () => {
      const s = await rawServer((socket) => socket.once('data', () => socket.write(pgMessage('R', int32(3)))));
      closers.push(() => s.close());
      for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
      expect((await runPostgres(cfg(s.port), {}, opts())).error?.code).toBe('secret_missing');
      await runPostgres(cfg(s.port), secrets, opts({ timeoutMs: 150 }));
      const sent = s.received().toString('latin1');
      expect(sent).toContain(PASSWORD);
      expect(sent).not.toContain(agentOwn);
      expect(sent).not.toContain('agent');
    });

    it('sends no startup parameters PgBouncer refuses', async () => {
      const s = await fake();
      await runPostgres(cfg(s.port), secrets, opts());
      expect(s.startup().filter((name) => /timeout|options|replication/.test(name))).toEqual([]);
    });
  });

  it('NODE_PG_FORCE_NATIVE has no influence: the JavaScript client behind the guard is used', async () => {
    const s = await fake({ password: PASSWORD });
    const child = new URL('./native-child.ts', import.meta.url);
    for (const env of [{}, { NODE_PG_FORCE_NATIVE: '1' }]) {
      const outcome = await runChild(child, [String(s.port)], 30_000, env);
      expect(outcome.stderr).toBe('');
      expect(outcome.stdout.trim()).toBe('ok 16.4');
    }
    // the main entry of pg itself does look at the variable, otherwise this would prove nothing
    const entry = await runChild(new URL('./native-child.ts', import.meta.url), ['entry'], 30_000, { NODE_PG_FORCE_NATIVE: '1' });
    expect(entry.stdout.trim()).not.toBe('javascript client');
    const normal = await runChild(new URL('./native-child.ts', import.meta.url), ['entry'], 30_000);
    expect(normal.stdout.trim()).toBe('javascript client');
  }, 120_000);

  it('gives the network policy the host without the root dot', async () => {
    const s = await fake();
    const seen: string[] = [];
    const dial: Dial = (target) => {
      seen.push(target.host);
      return Promise.resolve({ ok: true, address: '127.0.0.1' });
    };
    expect((await runPostgres(cfg(s.port, { host: 'db.example.' }), secrets, opts({ dial }))).ok).toBe(true);
    expect(seen).toEqual(['db.example']);
  });

  describe('answers of the server', () => {
    it.each([
      ['28P01', 'auth_failed'],
      ['28000', 'auth_failed'],
      ['3D000', 'database_not_found'],
      ['53300', 'too_many_connections'],
      ['57P03', 'unavailable'],
      ['57P01', 'unavailable'],
      ['08P01', 'query_failed'],
    ])('startup error %s is %s, without its text', async (state, code) => {
      const s = await fake({ startupError: state });
      const r = await runPostgres(cfg(s.port), secrets, opts());
      expect(r.error).toEqual({ code, params: {} });
      expect(JSON.stringify(r)).not.toContain('secret-server-text');
    });

    it.each([
      ['SELECT 1', '57014', 'statement_timeout'],
      ['BEGIN TRANSACTION READ ONLY', '25006', 'query_failed'],
      ['SET LOCAL statement_timeout = 5000', '42704', 'query_failed'],
      ['SHOW server_version', '42501', 'query_failed'],
      ['ROLLBACK', '57P01', 'unavailable'],
    ])('%s refused with %s is %s', async (sql, state, code) => {
      const s = await fake({ failOn: { sql, code: state } });
      const r = await runPostgres(cfg(s.port), secrets, opts());
      expect(r.error).toEqual({ code, params: {} });
      expect(r.payload).toBeNull();
      expect(JSON.stringify(r)).not.toContain('secret-server-text');
    });

    it('rejects a probe that does not return 1', async () => {
      const s = await fake({ mode: 'bad-probe' });
      expect((await runPostgres(cfg(s.port), secrets, opts())).error?.code).toBe('bad_response');
    });

    it('reports a connection lost in the middle', async () => {
      const s = await fake({ mode: 'drop-after-startup' });
      expect((await runPostgres(cfg(s.port), secrets, opts())).error?.code).toBe('connect_failed');
    });

    it.each(['x p@ss-Sup3rSecret! 16.4', '16.4 P@SS-sup3rsecret!', Buffer.from(PASSWORD).toString('hex'), 'PostgreSQL 16', '', '16.4\n<script>'.repeat(50)])('a version text with anything but a version is not shown: %j', async (serverVersion) => {
      const s = await fake({ serverVersion });
      const r = await runPostgres(cfg(s.port), secrets, opts());
      expect(r.ok).toBe(true);
      expect(r.payload?.server_version).toBeNull();
    });

    it('refuses a type byte, a second row or a second result the conversation has no place for', async () => {
      const done = (tag: string): Buffer => Buffer.concat([pgMessage('C', cstring(tag)), pgMessage('Z', Buffer.from('T'))]);
      const field = Buffer.concat([cstring('c'), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0)]);
      const head = pgMessage('T', Buffer.concat([int16(1), field]));
      const row = pgMessage('D', Buffer.concat([int16(1), int32(1), Buffer.from('1')]));
      for (const answer of [Buffer.concat([head, row, row, done('SELECT 2')]), Buffer.concat([head, row, pgMessage('C', cstring('SELECT 1')), head]), Buffer.concat([head, head])]) {
        const replies = [PG_STARTED, done('BEGIN'), done('SET'), answer];
        const s = await rawServer((socket) => {
          let step = 0;
          socket.on('data', () => socket.write(replies[step++] ?? Buffer.alloc(0)));
        });
        closers.push(() => s.close());
        expect((await runPostgres(cfg(s.port), secrets, opts())).error?.code).toBe('bad_response');
      }
    });
  });

  describe('another service on the port judges the target', () => {
    it.each([
      'SSH-2.0-OpenSSH_9.6\r\n',
      '220 mail.example ESMTP\r\n',
      'HTTP/1.1 400 Bad Request\r\n\r\n',
      'ERR unknown command\r\n',
      'Error: not a database\r\n',
      'Hello\r\n',
      'NOTICE * hello\r\n',
      'Not allowed\r\n',
      'READY\r\n',
      'Refused\r\n',
      'Connection refused\r\n',
      'CONNECTED\r\n',
      'Server busy\r\n',
      'Zzz\r\n',
      'Too many clients\r\n',
      'Denied\r\n',
      'Kill\r\n',
      '-ERR max number of clients reached\r\n',
      'AMQP\u0000\u0000\u0009\u0001',
      '\u0015\u0003\u0001\u0000\u0002\u0002(',
    ])('%j, with and without TLS', async (greeting) => {
      for (const ssl of [false, true]) {
        for (const when of ['at once', 'after the request'] as const) {
          const s = await rawServer((socket) => {
            if (when === 'at once') socket.end(greeting);
            else socket.once('data', () => socket.end(greeting));
          });
          closers.push(() => s.close());
          const r = await runPostgres(cfg(s.port, { ssl }), secrets, opts());
          const code = r.error?.code ?? 'bad_response';
          expect(r.ok).toBe(false);
          expect(POSTGRES_CODE_SUBJECTS[code], code).toBe('target');
          expect(POSTGRES_NOT_A_VERDICT.has(code), code).toBe(false);
        }
      }
    });
  });

  describe('TLS', () => {
    const tlsCfg = (port: number, extra: Record<string, unknown> = {}): Record<string, unknown> => cfg(port, { host: 'localhost', ssl: true, ca: { secret: 'ca' }, ...extra });

    it('verifies the server against the own CA', async () => {
      const s = await fake({ tls: true });
      const r = await runPostgres(tlsCfg(s.port), { ...secrets, ca: testPki().ca }, opts());
      expect(r.error).toBeNull();
      expect(r.payload?.tls_version).toBe('TLSv1.3');
    });

    it('accepts a CA bundle longer than 8 KB', async () => {
      const s = await fake({ tls: true });
      const bundle = testPki().otherCa.repeat(40) + testPki().ca;
      expect(bundle.length).toBeGreaterThan(16_384);
      expect((await runPostgres(tlsCfg(s.port), { ...secrets, ca: bundle }, opts())).error).toBeNull();
    });

    it('sends nothing but the TLS request before the server is verified', async () => {
      const s = await fake({ tls: true, password: PASSWORD });
      for (const ca of [testPki().otherCa]) {
        const r = await runPostgres(tlsCfg(s.port), { ...secrets, ca }, opts());
        expect(r.error?.code).toBe('tls_verify_failed');
      }
      const noCa = cfg(s.port, { host: 'localhost', ssl: true });
      expect((await runPostgres(noCa, secrets, opts())).error?.code).toBe('tls_verify_failed');
      expect((await runPostgres(tlsCfg(s.port, { host: 'wrong.example' }), { ...secrets, ca: testPki().ca }, opts())).error?.code).toBe('tls_verify_failed');
      expect(s.startup()).toEqual([]);
    });

    it('says whether the server was verified', async () => {
      const s = await fake({ tls: true });
      const verified = await runPostgres(tlsCfg(s.port), { ...secrets, ca: testPki().ca }, opts());
      expect(verified.payload?.tls_verified).toBe(true);
      const unverified = await runPostgres(cfg(s.port, { host: 'localhost', ssl: true, reject_unauthorized: false }), secrets, opts());
      expect(unverified.payload?.tls_verified).toBe(false);
      const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
      for (const r of [verified, unverified]) expect(AgentToServer.safeParse({ type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: null, payload: r.payload }).success).toBe(true);
    });

    it.each(brokenCaSecrets())('a CA secret that is no certificate is a fault of the configuration: %s', async (_name, ca) => {
      const s = await fake({ tls: true });
      for (const verify of [true, false]) {
        const r = await runPostgres(tlsCfg(s.port, { reject_unauthorized: verify }), { ...secrets, ca }, opts());
        expect(r.error).toEqual({ code: 'secret_invalid', params: { field: 'ca' } });
        expect(POSTGRES_CODE_SUBJECTS.secret_invalid).toBe('configuration');
      }
      expect(s.connections()).toBe(0);
    });

    it('accepts an unverified certificate only when reject_unauthorized is false', async () => {
      const s = await fake({ tls: true });
      expect((await runPostgres(cfg(s.port, { host: 'localhost', ssl: true, reject_unauthorized: false }), secrets, opts())).ok).toBe(true);
    });

    it('never goes on without TLS when the server has none', async () => {
      const s = await fake();
      const r = await runPostgres(cfg(s.port, { ssl: true, reject_unauthorized: false }), secrets, opts());
      expect(r.error?.code).toBe('tls_unsupported');
      expect(s.startup()).toEqual([]);
    });

    it.each([
      ['S with bytes glued to it', Buffer.concat([Buffer.from('S'), PG_STARTED])],
      ['N with bytes glued to it', Buffer.from('NN')],
      ['another byte', Buffer.from('X')],
    ])('refuses %s', async (_name, answer) => {
      const s = await rawServer((socket) => socket.once('data', () => socket.write(answer)));
      closers.push(() => s.close());
      expect((await runPostgres(cfg(s.port, { ssl: true }), secrets, opts())).error?.code).toBe('bad_response');
    });

    it('reports an old server that answers the TLS request with an error', async () => {
      const s = await rawServer((socket) => socket.once('data', () => socket.write('E')));
      closers.push(() => s.close());
      expect((await runPostgres(cfg(s.port, { ssl: true }), secrets, opts())).error?.code).toBe('tls_unsupported');
    });

    it('honours the lowest TLS version of the options', async () => {
      const s = await fake({ tls: true, tlsMaxVersion: 'TLSv1.2' });
      const good = await runPostgres(tlsCfg(s.port), { ...secrets, ca: testPki().ca }, opts());
      expect(good.payload?.tls_version).toBe('TLSv1.2');
      const strict = await runPostgres(tlsCfg(s.port), { ...secrets, ca: testPki().ca }, opts({ tlsMinVersion: 'TLSv1.3' }));
      expect(strict.error?.code).toBe('tls_failed');
    });
  });

  describe('input fails closed', () => {
    const base = cfg(5432);
    const cases: [string, Record<string, unknown>][] = [
      ['host', { ...base, host: '' }],
      ['host', { ...base, host: 'a b' }],
      ['host', { ...base, host: undefined }],
      ['port', { ...base, port: 0 }],
      ['port', { ...base, port: Number.NaN }],
      ['port', { ...base, port: '5432' }],
      ['db', { ...base, db: 'a\0b' }],
      ['db', { ...base, db: 'x'.repeat(64) }],
      ['user', { ...base, user: 5 }],
      ['user', { ...base, user: '  ' }],
      ['ssl', { ...base, ssl: 'yes' }],
      ['reject_unauthorized', { ...base, reject_unauthorized: undefined }],
      ['reject_unauthorized', { ...base, reject_unauthorized: 'false' }],
      ['password', { ...base, password: 'plain-text-password' }],
      ['password', { ...base, password: undefined }],
      ['ca', { ...base, ca: { secret: '' } }],
      ['ca', { ...base, ca: { secret: 'a', value: 'plain-text-password' } }],
    ];
    it.each(cases)('rejects a bad %s', async (field, config) => {
      const r = await runPostgres(config, secrets, opts());
      expect(r.error?.code).toBe('config_invalid');
      expect(r.error?.params['field']).toBe(field);
      expect(JSON.stringify(r)).not.toContain('plain-text-password');
    });

    it('rejects options that are not given', async () => {
      const without = { ...opts() };
      Reflect.deleteProperty(without, 'tlsMinVersion');
      expect((await runPostgres(base, secrets, without)).error).toEqual({ code: 'options_invalid', params: { field: 'tlsMinVersion' } });
    });
  });

  it('maps every SQLSTATE to a code', () => {
    expect(classifySqlState('57P02')).toBe('unavailable');
    expect(classifySqlState('42501')).toBe('query_failed');
  });
});

describe('PgGuard', () => {
  const STATEMENT_MAP = new Map([['SELECT 1', 'row'], ['BEGIN', 'nothing']] as const);
  const started = (): PgGuard => {
    const guard = new PgGuard(startupMessage('u', 'd'), STATEMENT_MAP);
    guard.outgoing(Buffer.from('whatever pg built'));
    guard.incoming(PG_STARTED);
    return guard;
  };
  const query = (text: string): Buffer => pgMessage('Q', cstring(text));

  it('replaces the startup message and lets only the known statements out', () => {
    const guard = new PgGuard(startupMessage('u', 'd'), STATEMENT_MAP);
    expect(guard.outgoing(Buffer.from('anything')).equals(startupMessage('u', 'd'))).toBe(true);
    // not before the server is ready
    expect(() => guard.outgoing(query('SELECT 1'))).toThrow('bad_response');
    for (const text of ['SELECT 2', 'SELECT 1;', 'SELECT 1; DROP TABLE x', 'select 1', '']) expect(() => started().outgoing(query(text)), text).toThrow('bad_response');
    expect(started().outgoing(query('SELECT 1')).equals(query('SELECT 1'))).toBe(true);
    // two queries at once, a parse message, a password after the login
    const busy = started();
    busy.outgoing(query('SELECT 1'));
    expect(() => busy.outgoing(query('SELECT 1'))).toThrow('bad_response');
    expect(() => started().outgoing(pgMessage('P', cstring('')))).toThrow('bad_response');
    expect(() => started().outgoing(pgMessage('p', cstring('x')))).toThrow('bad_response');
  });

  it('delivers complete messages only, however they are cut', () => {
    const guard = new PgGuard(startupMessage('u', 'd'), new Map());
    guard.outgoing(Buffer.alloc(1));
    const pieces = [...PG_STARTED].flatMap((byte) => guard.incoming(Buffer.from([byte])));
    expect(pieces).toHaveLength(4);
    expect(Buffer.concat(pieces).equals(PG_STARTED)).toBe(true);
  });

  it('accepts a message exactly at its limit and refuses one byte more before its body arrives', () => {
    const limits: readonly [string, number][] = [['S', 64 * 1024], ['C', 256], ['R', 4096], ['Z', 5], ['K', 12]];
    for (const [type, limit] of limits) {
      const header = (length: number): Buffer => Buffer.concat([Buffer.from(type), int32(length)]);
      expect(new PgGuard(Buffer.alloc(0), new Map()).incoming(header(limit))).toEqual([]);
      expect(() => new PgGuard(Buffer.alloc(0), new Map()).incoming(header(limit + 1)), type).toThrow('response_too_large');
    }
  });

  it('bounds the number of messages and of bytes of the whole conversation', () => {
    const notice = pgMessage('N', Buffer.concat([cstring('SNOTICE'), Buffer.from([0])]));
    const many = started();
    expect(() => {
      for (let i = 0; i < 600; i += 1) many.incoming(notice);
    }).toThrow('response_too_large');
    const big = started();
    const status = pgMessage('S', Buffer.concat([cstring('n'), cstring('v'.repeat(60_000))]));
    expect(() => {
      for (let i = 0; i < 6; i += 1) big.incoming(status);
    }).toThrow('response_too_large');
  });

  // The stream behind the guard catches what pg throws, so a hole in the guard would not fail the fuzz. Every rule is proved here.
  describe('refuses before pg sees a byte', () => {
    const field = (format = 0): Buffer => Buffer.concat([cstring('c'), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(format)]);
    const described = Buffer.concat([int16(1), field()]);
    const row = Buffer.concat([int16(1), int32(1), Buffer.from('1')]);
    const complete = pgMessage('C', cstring('SELECT 1'));
    const error = pgMessage('E', Buffer.concat([cstring('C42601'), Buffer.from([0])]));
    const raw = (type: string, length: number, body = Buffer.alloc(0)): Buffer => Buffer.concat([Buffer.from(type), int32(length), body]);
    const at = { auth: () => new PgGuard(Buffer.alloc(0), new Map()), idle: started, query: () => { const guard = started(); guard.outgoing(query('SELECT 1')); return guard; }, command: () => { const guard = started(); guard.outgoing(query('BEGIN')); return guard; } };
    const sasl = pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0])]));
    const first = (text: string): Buffer => pgMessage('R', Buffer.concat([int32(11), Buffer.from(text)]));
    const good = 'r=nonce,s=c2FsdA==,i=4096';

    const refusals: readonly (readonly [string, keyof typeof at, readonly Buffer[]])[] = [
      ['length 0', 'auth', [raw('N', 0)]],
      ['length 3', 'auth', [raw('N', 3)]],
      ['a negative length', 'auth', [raw('N', -1)]],
      ['a type without a place', 'auth', [Buffer.from('A')]],
      ['a parameter before the login', 'auth', [pgMessage('S', Buffer.concat([cstring('a'), cstring('b')]))]],
      ['a parameter without its second zero', 'idle', [pgMessage('S', Buffer.concat([cstring('a'), Buffer.from('b')]))]],
      ['a parameter without any zero', 'idle', [pgMessage('S', Buffer.from('ab'))]],
      ['a parameter with a third text', 'idle', [pgMessage('S', Buffer.concat([cstring('a'), cstring('b'), cstring('c')]))]],
      ['an empty parameter', 'idle', [pgMessage('S', Buffer.alloc(0))]],
      ['key data of another size', 'auth', [pgMessage('R', int32(0)), pgMessage('K', int32(1))]],
      ['key data after the login', 'idle', [pgMessage('K', Buffer.concat([int32(1), int32(2)]))]],
      ['a notice without its last zero', 'auth', [pgMessage('N', cstring('Mtext'))]],
      ['a notice with bytes after its last zero', 'auth', [pgMessage('N', Buffer.concat([cstring('Mtext'), Buffer.from([0, 0])]))]],
      ['a notice with an unterminated field', 'auth', [pgMessage('N', Buffer.from('Mtext'))]],
      ['a notice with a field type that is no letter', 'auth', [pgMessage('N', Buffer.from([0xc3, 0x41, 0, 0]))]],
      ['an empty notice', 'auth', [pgMessage('N', Buffer.alloc(0))]],
      ['an error without a code', 'auth', [pgMessage('E', Buffer.concat([cstring('Mtext'), Buffer.from([0])]))]],
      ['a second error of one query', 'query', [error, error]],
      ['an error after the result', 'command', [complete, error]],
      ['ready with a longer body', 'auth', [pgMessage('R', int32(0)), raw('Z', 6, Buffer.from('II'))]],
      ['ready with an unknown status', 'auth', [pgMessage('R', int32(0)), pgMessage('Z', Buffer.from('X'))]],
      ['ready without a body', 'auth', [pgMessage('R', int32(0)), raw('Z', 4)]],
      ['ready before the login', 'auth', [pgMessage('Z', Buffer.from('I'))]],
      ['ready nobody asked for', 'idle', [pgMessage('Z', Buffer.from('I'))]],
      ['ready before the result', 'query', [pgMessage('Z', Buffer.from('I'))]],
      ['ready after a description', 'query', [pgMessage('T', described), pgMessage('Z', Buffer.from('I'))]],
      ['a description nobody asked for', 'idle', [pgMessage('T', described)]],
      ['two columns', 'query', [pgMessage('T', Buffer.concat([int16(2), field(), field()]))]],
      ['no columns', 'query', [pgMessage('T', int16(0))]],
      ['minus one columns', 'query', [pgMessage('T', Buffer.concat([int16(-1), field()]))]],
      ['a column without a terminator', 'query', [pgMessage('T', Buffer.concat([int16(1), Buffer.alloc(20, 0x41)]))]],
      ['a column that is too short', 'query', [pgMessage('T', described.subarray(0, described.length - 1))]],
      ['a column that is too long', 'query', [pgMessage('T', Buffer.concat([described, Buffer.from([0])]))]],
      ['a binary column', 'query', [pgMessage('T', Buffer.concat([int16(1), field(1)]))]],
      ['a description of one byte', 'query', [pgMessage('T', Buffer.from([0]))]],
      ['a second description', 'query', [pgMessage('T', described), pgMessage('T', described)]],
      ['a row without a description', 'query', [pgMessage('D', row)]],
      ['a row nobody asked for', 'idle', [pgMessage('D', row)]],
      ['a second row', 'query', [pgMessage('T', described), pgMessage('D', row), pgMessage('D', row)]],
      ['a row of two columns', 'query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(2), int32(-1), int32(-1)]))]],
      ['a row of minus one columns', 'query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(-1), int32(-1)]))]],
      ['a value longer than its row', 'query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(1), int32(2), Buffer.from('1')]))]],
      ['a value shorter than its row', 'query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(1), int32(0), Buffer.from('1')]))]],
      ['a value of length minus two', 'query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(1), int32(-2)]))]],
      ['a row without a value', 'query', [pgMessage('T', described), pgMessage('D', int16(1))]],
      ['a result without a row', 'query', [complete]],
      ['a result after the description of a row', 'query', [pgMessage('T', described), complete]],
      ['a description from a statement without rows', 'command', [pgMessage('T', described)]],
      ['a row from a statement without rows', 'command', [pgMessage('D', row)]],
      ['a result without its zero', 'command', [pgMessage('C', Buffer.from('SELECT 1'))]],
      ['a result with bytes after its zero', 'command', [pgMessage('C', Buffer.concat([cstring('SELECT 1'), Buffer.from('x')]))]],
      ['an empty result', 'command', [pgMessage('C', Buffer.alloc(0))]],
      ['a second result', 'command', [complete, complete]],
      ['a result after an error', 'command', [error, complete]],
      ['a result nobody asked for', 'idle', [complete]],
      ['a login message without a code', 'auth', [pgMessage('R', Buffer.from([0]))]],
      ['an unknown login message', 'auth', [pgMessage('R', int32(99))]],
      ['a login that is too long', 'auth', [pgMessage('R', Buffer.concat([int32(0), Buffer.from('x')]))]],
      ['a password request that is too long', 'auth', [pgMessage('R', Buffer.concat([int32(3), Buffer.from('x')]))]],
      ['a salt of three bytes', 'auth', [pgMessage('R', Buffer.concat([int32(5), Buffer.from('abc')]))]],
      ['a second password request', 'auth', [pgMessage('R', int32(3)), pgMessage('R', int32(3))]],
      ['a login message after the login', 'idle', [pgMessage('R', int32(0))]],
      ['a list of methods without its end', 'auth', [pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256')]))]],
      ['a list of methods with bytes after its end', 'auth', [pgMessage('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0, 0])]))]],
      ['seventeen methods', 'auth', [pgMessage('R', Buffer.concat([int32(10), ...Array.from({ length: 17 }, () => cstring('SCRAM-SHA-256')), Buffer.from([0])]))]],
      ['SCRAM data before its begin', 'auth', [first(good)]],
      ['SCRAM data twice', 'auth', [sasl, first(good), first(good)]],
      ['an end of SCRAM before its data', 'auth', [sasl, pgMessage('R', Buffer.concat([int32(12), Buffer.from('v=x')]))]],
      ['an empty end of SCRAM', 'auth', [sasl, first(good), pgMessage('R', int32(12))]],
      ['a login before SCRAM ended', 'auth', [sasl, pgMessage('R', int32(0))]],
      ['a login before the proof of the server', 'auth', [sasl, first(good), pgMessage('R', int32(0))]],
      ['a password request during SCRAM', 'auth', [sasl, pgMessage('R', int32(3))]],
      ['a SCRAM count above the cap', 'auth', [sasl, first('r=nonce,s=c2FsdA==,i=100001')]],
      ['a SCRAM count of zero', 'auth', [sasl, first('r=nonce,s=c2FsdA==,i=0')]],
      ['a SCRAM extension', 'auth', [sasl, first('m=x,r=nonce,s=c2FsdA==,i=4096')]],
      ['a SCRAM nonce that is too long', 'auth', [sasl, first(`r=${'n'.repeat(257)},s=c2FsdA==,i=4096`)]],
    ];
    it.each(refusals)('%s', (_name, phase, frames) => {
      const guard = at[phase]();
      const last = frames.at(-1) ?? Buffer.alloc(0);
      // everything before the bad message is accepted, so it is this rule that refuses
      for (const frame of frames.slice(0, -1)) expect(guard.incoming(frame)).toHaveLength(1);
      expect(() => guard.incoming(last)).toThrow(/^(?:bad_response|response_too_large|too_costly)$/);
    });

    it('and accepts the same messages when they are well formed and in their place', () => {
      const conversations: readonly (readonly [keyof typeof at, readonly Buffer[]])[] = [
        ['auth', [sasl, first(good), pgMessage('R', Buffer.concat([int32(12), Buffer.from('v=x')])), pgMessage('R', int32(0)), pgMessage('Z', Buffer.from('I'))]],
        ['auth', [sasl, first('r=nonce,s=c2FsdA==,i=100000')]],
        ['auth', [pgMessage('R', Buffer.concat([int32(5), Buffer.from('abcd')])), pgMessage('R', int32(0))]],
        ['auth', [pgMessage('R', Buffer.concat([int32(10), ...Array.from({ length: 16 }, () => cstring('SCRAM-SHA-256')), Buffer.from([0])]))]],
        ['auth', [pgMessage('N', Buffer.concat([cstring('Mtext'), Buffer.from([0])])), error]],
        ['query', [pgMessage('T', described), pgMessage('D', row), complete, pgMessage('Z', Buffer.from('T'))]],
        ['query', [pgMessage('T', described), pgMessage('D', Buffer.concat([int16(1), int32(-1)])), complete]],
        ['command', [complete, pgMessage('Z', Buffer.from('T'))]],
        ['query', [pgMessage('T', described), error, pgMessage('Z', Buffer.from('E'))]],
        ['idle', [pgMessage('S', Buffer.concat([cstring('a'), cstring('b')])), error]],
      ];
      for (const [phase, frames] of conversations) {
        const guard = at[phase]();
        for (const frame of frames) expect(guard.incoming(frame)).toEqual([frame]);
      }
    });
  });

  it('keeps the SQLSTATE and nothing else of an error', () => {
    const guard = new PgGuard(Buffer.alloc(0), new Map());
    guard.incoming(pgMessage('E', Buffer.concat([cstring('SFATAL'), cstring('C28P01'), cstring('Mtext'), Buffer.from([0])])));
    expect(guard.sqlState).toBe('28P01');
    for (const state of ['', '28p01', '28P011', 'x'.repeat(100)]) {
      expect(() => new PgGuard(Buffer.alloc(0), new Map()).incoming(pgMessage('E', Buffer.concat([cstring(`C${state}`), Buffer.from([0])])))).toThrow('bad_response');
    }
  });
});
