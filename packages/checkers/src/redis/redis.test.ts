import { AgentToServer } from '@dozor/contracts/agent-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckClock, Dial } from '../data-shared/index.ts';
import { contractSample } from '../data-shared/testing/contract-samples.ts';
import { redisBulk } from '../data-shared/testing/hostile-cases.ts';
import { rawServer, settled } from '../data-shared/testing/harness.ts';
import { REDIS_OPTIONS } from '../data-shared/testing/options.ts';
import { brokenCaSecrets } from '../data-shared/testing/broken-ca.ts';
import { testPki } from '../data-shared/testing/pki.ts';
import { infoText, startFakeRedis, type FakeRedis, type FakeRedisOptions } from './fake-redis.ts';
import { classifyRedisError, evaluateRedis, parseInfo, REDIS_CODE_SUBJECTS, REDIS_NOT_A_VERDICT, runRedis, type RedisPolicy, type RedisResult, type RedisRunOptions } from './index.ts';
import { MAX_INFO_BYTES, RedisGuard, singleCommand } from './redis-guard.ts';

const PASSWORD = 'r3dis-Sup3rSecret';
const loopback: Dial = () => Promise.resolve({ ok: true, address: '127.0.0.1' });
const POLICY: RedisPolicy = REDIS_OPTIONS.policy;

let tick = 0;
const clock: CheckClock = { now: () => (tick += 5) };

function opts(extra: Partial<RedisRunOptions> = {}): RedisRunOptions {
  return { ...REDIS_OPTIONS, clock, dial: loopback, timeoutMs: 5000, ...extra };
}

function cfg(port: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { host: '127.0.0.1', port, tls: false, ...extra };
}

const closers: (() => Promise<void>)[] = [];
async function fake(options: FakeRedisOptions = {}): Promise<FakeRedis> {
  const s = await startFakeRedis(options);
  closers.push(() => s.close());
  return s;
}
async function raw(reply: Buffer | string, when: 'greeting' | 'first' = 'first'): Promise<number> {
  const s = await rawServer((socket) => {
    if (when === 'greeting') socket.end(reply);
    else socket.once('data', () => socket.end(reply));
  });
  closers.push(() => s.close());
  return s.port;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((close) => close()));
});

const RUN_A = 'a'.repeat(40);
const RUN_B = 'b'.repeat(40);

describe('redis checker', () => {
  it('sends PING and INFO and nothing else', async () => {
    const s = await fake({ info: infoText({ connected_clients: 12 }) });
    const r = await runRedis(cfg(s.port), {}, opts());
    expect(r).toEqual({
      ok: true,
      latency_ms: 5,
      error: null,
      payload: {
        redis_version: '7.4.1',
        tls: false,
        tls_version: null,
        tls_verified: null,
        hit_rate_pct: 90,
        hit_rate_state: 'measured',
        used_memory: 1000,
        maxmemory: 4000,
        mem_pct: 25,
        memory_state: 'limited',
        connected_clients: 12,
        violations: [],
      },
      state: null,
    });
    expect(s.commands).toEqual([['PING'], ['INFO']]);
    await settled(() => s.open() === 0);
    expect(s.open()).toBe(0);
    expect(s.connections()).toBe(1);
  });

  it('runs with the sample of the contract: thresholds are percent', async () => {
    // the sample has the ACL user "dozor"
    const s = await fake({ password: PASSWORD, username: 'dozor', info: infoText({ keyspace_hits: 80, keyspace_misses: 20, used_memory: 89, maxmemory: 100 }) });
    const config = { ...contractSample('redis'), port: s.port };
    const r = await runRedis(config, { password: PASSWORD }, opts());
    expect(r.error).toBeNull();
    expect(r.payload?.hit_rate_pct).toBe(80);
    const low = await fake({ password: PASSWORD, username: 'dozor', info: infoText({ keyspace_hits: 79, keyspace_misses: 21 }) });
    const failed = await runRedis({ ...contractSample('redis'), port: low.port }, { password: PASSWORD }, opts());
    expect(failed.error).toEqual({ code: 'hit_rate_low', params: { hit_rate_pct: 79, min_hit_rate: 80 } });
    // 1 is one percent, not everything
    const one = await fake({ info: infoText({ keyspace_hits: 2, keyspace_misses: 98 }) });
    expect((await runRedis(cfg(one.port, { min_hit_rate: 1 }), {}, opts())).ok).toBe(true);
  });

  it('gives a result the contract accepts as it is stored', async () => {
    const s = await fake();
    const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
    for (const r of [await runRedis(cfg(s.port), {}, opts()), await runRedis(cfg(1), {}, opts())]) {
      const message = { type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: r.error?.code ?? null, payload: r.payload };
      expect(AgentToServer.safeParse(message).success).toBe(true);
    }
  });

  describe('authentication', () => {
    it('sends AUTH first and never returns the password', async () => {
      const s = await fake({ password: PASSWORD });
      const good = await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: PASSWORD }, opts());
      expect(good.ok).toBe(true);
      expect(s.commands).toEqual([['AUTH', PASSWORD], ['PING'], ['INFO']]);
      const wrong = await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: 'bad-guess-value' }, opts());
      expect(wrong.error).toEqual({ code: 'auth_failed', params: {} });
      for (const r of [good, wrong]) for (const text of [PASSWORD, 'bad-guess-value']) expect(JSON.stringify(r)).not.toContain(text);
    });

    it('sends any password as one argument, whatever bytes it has', async () => {
      // a NUL is refused by the contract (SecretValue)
      const odd = 'a\r\n*1\r\n$8\r\nFLUSHALL\r\n"пароль" x';
      const s = await fake({ password: odd });
      const r = await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: odd }, opts());
      expect(r.error).toBeNull();
      expect(s.commands).toEqual([['AUTH', odd], ['PING'], ['INFO']]);
    });

    it('works with a password of the largest size the contract allows', async () => {
      const long = 'x'.repeat(65_536);
      const s = await fake({ password: long });
      expect((await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: long }, opts())).error).toBeNull();
    });

    it('needs the secrets the config refers to', async () => {
      expect((await runRedis(cfg(1, { password: { secret: 'x' } }), {}, opts())).error).toEqual({ code: 'secret_missing', params: { field: 'password' } });
      expect((await runRedis(cfg(1, { password: { secret: 'x' } }), { password: 'x'.repeat(65_537) }, opts())).error).toEqual({ code: 'secret_invalid', params: { field: 'password' } });
      expect((await runRedis(cfg(1, { tls: true, ca: { secret: 'x' } }), {}, opts())).error).toEqual({ code: 'secret_missing', params: { field: 'ca' } });
    });

    it('does not warn on the console about the password', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const s = await fake();
      const r = await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: 'whatever' }, opts());
      expect(r.error?.code).toBe('auth_not_configured');
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('authenticates an ACL user with AUTH user password, and the default user with AUTH password', async () => {
    const s = await fake({ password: PASSWORD, username: 'monitor' });
    const r = await runRedis(cfg(s.port, { username: 'monitor', password: { secret: 'r' } }), { password: PASSWORD }, opts());
    expect(r.error).toBeNull();
    expect(s.commands[0]).toEqual(['AUTH', 'monitor', PASSWORD]);
    expect((await runRedis(cfg(s.port, { username: 'other', password: { secret: 'r' } }), { password: PASSWORD }, opts())).error?.code).toBe('auth_failed');
    expect((await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: PASSWORD }, opts())).error?.code).toBe('auth_failed');
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    const plain = await fake({ password: PASSWORD });
    await runRedis(cfg(plain.port, { password: { secret: 'r' } }), { password: PASSWORD }, opts());
    expect(plain.commands[0]).toEqual(['AUTH', PASSWORD]);
  });

  it('names the command an ACL refused', async () => {
    const info = await fake({ denied: ['INFO'] });
    expect((await runRedis(cfg(info.port), {}, opts())).error).toEqual({ code: 'acl_denied', params: { command: 'info' } });
    const ping = await fake({ denied: ['PING'] });
    expect((await runRedis(cfg(ping.port), {}, opts())).error).toEqual({ code: 'acl_denied', params: { command: 'ping' } });
  });

  it.each([
    ['WRONGPASS invalid user alice', 'auth_failed'],
    ['ERR invalid password', 'auth_failed'],
    ['NOAUTH Authentication required.', 'auth_required'],
    ['ERR operation not permitted', 'auth_required'],
    ['ERR Client sent AUTH, but no password is set', 'auth_not_configured'],
    ['ERR AUTH <password> called without any password configured for the default user.', 'auth_not_configured'],
    ['ERR max number of clients reached', 'too_many_connections'],
    ['DENIED Redis is running in protected mode because', 'protected_mode'],
    ['LOADING Redis is loading the dataset in memory', 'unavailable'],
    ['BUSY Redis is busy running a script', 'unavailable'],
    ['MASTERDOWN Link with MASTER is down', 'unavailable'],
    ['NOPERM this user has no permissions', 'acl_denied'],
    ['ERR unknown command', 'command_failed'],
    ['', 'command_failed'],
  ])('%s is %s', async (line, code) => {
    expect(classifyRedisError(line)).toBe(code);
    const r = await runRedis(cfg(await raw(`-${line}\r\n`)), {}, opts());
    expect(r.error?.code).toBe(code);
    if (line.length > 3) expect(JSON.stringify(r)).not.toContain(line);
  });

  it.each([
    ['-ERR max number of clients reached\r\n', 'too_many_connections'],
    ['-DENIED Redis is running in protected mode because protected mode is enabled\r\n', 'protected_mode'],
    ['+OK\r\n', 'bad_response'],
    ['$5\r\nhello\r\n', 'bad_response'],
    ['HTTP/1.1 400 Bad Request\r\n', 'bad_response'],
  ])('a server that speaks first with %j gives %s', async (greeting, code) => {
    const r = await runRedis(cfg(await raw(greeting, 'greeting')), {}, opts());
    expect(r.error?.code).toBe(code);
  });

  it('fails on a PING answer that is not PONG and on an INFO that is not a bulk string', async () => {
    const s = await fake({ mode: 'bad-ping' });
    expect((await runRedis(cfg(s.port), {}, opts())).error?.code).toBe('bad_response');
    for (const info of ['+OK\r\n', '$-1\r\n', ':1\r\n', '*0\r\n']) {
      const server = await rawServer((socket) => {
        socket.once('data', () => {
          socket.write('+PONG\r\n');
          socket.once('data', () => socket.write(info));
        });
      });
      closers.push(() => server.close());
      expect((await runRedis(cfg(server.port), {}, opts())).error?.code, info).toBe('bad_response');
    }
  });

  it.each(['SSH-2.0-OpenSSH_9.6\r\n', '220 mail.example ESMTP\r\n', 'HTTP/1.1 400 Bad Request\r\n\r\n', '$999999999\r\n', `+${'x'.repeat(2000)}`, `-${'x'.repeat(20_000)}`, 'E', 'AMQP\u0000\u0000\u0009\u0001'])(
    'another service on the port judges the target: %j',
    async (greeting) => {
      for (const when of ['greeting', 'first'] as const) {
        const r = await runRedis(cfg(await raw(greeting, when)), {}, opts());
        const code = r.error?.code ?? 'bad_response';
        expect(r.ok).toBe(false);
        expect(REDIS_CODE_SUBJECTS[code], code).toBe('target');
        expect(REDIS_NOT_A_VERDICT.has(code), code).toBe(false);
      }
    },
  );

  it('does not retry or reconnect', async () => {
    const s = await fake({ mode: 'drop' });
    expect((await runRedis(cfg(s.port), {}, opts())).error?.code).toBe('connect_failed');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(s.connections()).toBe(1);
  });

  describe('hit rate and memory', () => {
    const run = async (info: string, extra: Record<string, unknown>, options: Partial<RedisRunOptions> = {}): Promise<RedisResult> => {
      const s = await fake({ info });
      return runRedis(cfg(s.port, extra), {}, opts(options));
    };

    it('passes exactly at min_hit_rate and fails just below it', async () => {
      expect((await run(infoText({ keyspace_hits: 57, keyspace_misses: 43 }), { min_hit_rate: 57 })).ok).toBe(true);
      const below = await run(infoText({ keyspace_hits: 569_999, keyspace_misses: 430_001 }), { min_hit_rate: 57 });
      expect(below.error?.code).toBe('hit_rate_low');
      expect(below.payload?.violations).toEqual(['hit_rate_low']);
    });

    it('every whole percent is exact: at the threshold is fine, one read less is not', () => {
      for (let pct = 1; pct <= 100; pct += 1) {
        const at = evaluateRedis({ hits: pct, misses: 100 - pct }, { used: null, max: null }, { min_hit_rate: pct }, POLICY);
        expect(at.violations, String(pct)).toEqual([]);
        const below = evaluateRedis({ hits: pct * 1000 - 1, misses: (100 - pct) * 1000 + 1 }, { used: null, max: null }, { min_hit_rate: pct }, POLICY);
        expect(below.violations, String(pct)).toEqual(['hit_rate_low']);
      }
    });

    it('memory: reaching max_mem_pct is a failure (BUSINESS_LOGIC 3), one byte less is not', async () => {
      const exact = await run(infoText({ used_memory: 3000, maxmemory: 4000 }), { max_mem_pct: 75 });
      expect(exact.error).toEqual({ code: 'memory_high', params: { mem_pct: 75, max_mem_pct: 75 } });
      const below = await run(infoText({ used_memory: 2999, maxmemory: 4000 }), { max_mem_pct: 75 });
      expect(below.ok).toBe(true);
      for (let pct = 1; pct <= 100; pct += 1) {
        const memory = (used: number): readonly string[] => evaluateRedis(null, { used, max: 100_000 }, { max_mem_pct: pct }, POLICY).violations;
        expect(memory(pct * 1000), String(pct)).toEqual(['memory_high']);
        expect(memory(pct * 1000 - 1), String(pct)).toEqual([]);
      }
    });

    it('no traffic follows the policy', async () => {
      const info = infoText({ keyspace_hits: 0, keyspace_misses: 0 });
      const ok = await run(info, { min_hit_rate: 90 });
      expect(ok.ok).toBe(true);
      expect(ok.payload).toMatchObject({ hit_rate_pct: null, hit_rate_state: 'no_traffic' });
      const fail = await run(info, { min_hit_rate: 90 }, { policy: { ...POLICY, noTraffic: 'fail' } });
      expect(fail.error).toEqual({ code: 'no_traffic', params: {} });
      // without a threshold nothing is asked
      expect((await run(info, {}, { policy: { ...POLICY, noTraffic: 'fail' } })).ok).toBe(true);
    });

    it('no memory limit follows the policy', async () => {
      const info = infoText({ used_memory: 5000, maxmemory: 0 });
      const ok = await run(info, { max_mem_pct: 10 });
      expect(ok.ok).toBe(true);
      expect(ok.payload).toMatchObject({ mem_pct: null, memory_state: 'unlimited' });
      expect(JSON.stringify(ok)).not.toMatch(/Infinity|NaN/);
      const fail = await run(info, { max_mem_pct: 10 }, { policy: { ...POLICY, unlimitedMemory: 'fail' } });
      expect(fail.error).toEqual({ code: 'memory_unlimited', params: {} });
      expect((await run(info, {}, { policy: { ...POLICY, unlimitedMemory: 'fail' } })).ok).toBe(true);
    });

    it('fails closed when a threshold is set and the number it needs is missing or garbage', async () => {
      for (const garbage of ['abc', '-1', '', '1.5', '1e3', ' 1', '99999999999999999']) {
        expect((await run(infoText({ keyspace_hits: garbage }), { min_hit_rate: 50 })).error?.code, garbage).toBe('bad_response');
        expect((await run(infoText({ maxmemory: garbage }), { max_mem_pct: 50 })).error?.code, garbage).toBe('bad_response');
        expect((await run(infoText({ used_memory: garbage }), { max_mem_pct: 50 })).error?.code, garbage).toBe('bad_response');
      }
      expect((await run('redis_version:7.2.0\r\n', { min_hit_rate: 0 })).error?.code).toBe('bad_response');
    });

    it('does not need the numbers when no threshold is set', async () => {
      const r = await run('# Server\r\nredis_version:7.2.0\r\n', {});
      expect(r.ok).toBe(true);
      expect(r.payload).toMatchObject({ hit_rate_state: 'unknown', memory_state: 'unknown', connected_clients: null });
    });

    it('lists every violation, the first one is the error', async () => {
      const r = await run(infoText({ keyspace_hits: 1, keyspace_misses: 9, used_memory: 4000, maxmemory: 4000 }), { min_hit_rate: 50, max_mem_pct: 90 });
      expect(r.error?.code).toBe('hit_rate_low');
      expect(r.payload?.violations).toEqual(['hit_rate_low', 'memory_high']);
    });

    describe('window between two runs', () => {
      const policy: RedisPolicy = { ...POLICY, hitRateWindow: 'between_runs' };
      const counters = (hits: number, misses: number, run_id = RUN_A): string => infoText({ keyspace_hits: hits, keyspace_misses: misses, run_id });

      it('measures only what happened since the previous run', async () => {
        const s = await fake({ info: counters(1_000_000, 0) });
        const at = cfg(s.port, { min_hit_rate: 80 });
        const first = await runRedis(at, {}, opts({ policy }));
        expect(first.payload).toMatchObject({ hit_rate_state: 'no_baseline', hit_rate_pct: null });
        expect(first.ok).toBe(true);
        expect(first.state).toMatchObject({ hits: 1_000_000, misses: 0 });
        s.setInfo(counters(1_000_010, 90));
        const second = await runRedis(at, {}, opts({ policy, state: first.state }));
        expect(second.error).toEqual({ code: 'hit_rate_low', params: { hit_rate_pct: 10, min_hit_rate: 80 } });
        // the same counters since the start of the server look healthy
        expect((await runRedis(at, {}, opts())).ok).toBe(true);
        const idle = await runRedis(at, {}, opts({ policy, state: second.state }));
        expect(idle.payload?.hit_rate_state).toBe('no_traffic');
      });

      it('starts again after a restart, a counter reset, another target or a broken state', async () => {
        const s = await fake({ info: counters(100, 100) });
        const at = cfg(s.port, { min_hit_rate: 80 });
        const { state } = await runRedis(at, {}, opts({ policy }));
        s.setInfo(counters(200, 900, RUN_B));
        expect((await runRedis(at, {}, opts({ policy, state }))).payload?.hit_rate_state).toBe('no_baseline');
        s.setInfo(counters(5, 5));
        expect((await runRedis(at, {}, opts({ policy, state }))).payload?.hit_rate_state).toBe('no_baseline');
        s.setInfo(counters(100, 5));
        expect((await runRedis(at, {}, opts({ policy, state }))).payload?.hit_rate_state).toBe('no_baseline');
        s.setInfo(counters(200, 900));
        expect((await runRedis({ ...at, host: 'other.example' }, {}, opts({ policy, state }))).payload?.hit_rate_state).toBe('no_baseline');
        for (const broken of [{ ...state, hits: Number.NaN }, { ...state, misses: -1 }, { source: state?.source }, 'x', 5, []]) {
          const r = await runRedis(at, {}, opts({ policy, state: broken as never }));
          expect(r.payload?.hit_rate_state).toBe('no_baseline');
        }
        expect((await runRedis(at, {}, opts({ policy, state }))).error?.code).toBe('hit_rate_low');
      });

      it('fails closed without a run id and keeps the state when the run fails', async () => {
        const s = await fake({ info: infoText({}) });
        const state = { source: 'x', hits: 1, misses: 2 };
        const r = await runRedis(cfg(s.port, { min_hit_rate: 80 }), {}, opts({ policy, state }));
        expect(r.error?.code).toBe('bad_response');
        expect(r.state).toEqual(state);
        expect((await runRedis(cfg(1), {}, opts({ policy, state }))).state).toEqual(state);
      });

      it('keeps no text of the server in the state', async () => {
        const s = await fake({ info: counters(1, 1) });
        const { state } = await runRedis(cfg(s.port), {}, opts({ policy }));
        expect(JSON.stringify(state)).not.toContain(RUN_A);
        expect(Object.keys(state ?? {}).sort()).toEqual(['hits', 'misses', 'source']);
      });
    });
  });

  it('shows a version only when it is one and does not carry the secret', async () => {
    for (const redis_version of [PASSWORD, `7.4 ${PASSWORD}`, Buffer.from(PASSWORD).toString('base64'), '<b>7</b>', '']) {
      const s = await fake({ password: PASSWORD, info: infoText({ redis_version }) });
      const r = await runRedis(cfg(s.port, { password: { secret: 'r' } }), { password: PASSWORD }, opts());
      expect(r.ok).toBe(true);
      expect(r.payload?.redis_version, redis_version).toBeNull();
    }
  });

  it('parseInfo ignores comments, repeated keys, junk and keys nobody asked for', () => {
    const info = parseInfo('# Memory\r\nused_memory:12\r\nused_memory:99\r\nnonsense\r\nmaxmemory:1e3\r\nkeyspace_hits:7\r\n__proto__:1\r\n:5\r\n', []);
    expect(info).toEqual({ redis_version: null, run_id: null, keyspace_hits: 7, keyspace_misses: null, used_memory: 12, maxmemory: null, connected_clients: null });
    expect(parseInfo(`run_id:${'A'.repeat(40)}\r\n`, []).run_id).toBeNull();
  });

  describe('TLS', () => {
    const tlsCfg = (port: number, extra: Record<string, unknown> = {}): Record<string, unknown> => cfg(port, { host: 'localhost', tls: true, ca: { secret: 'ca' }, ...extra });

    it('says whether the server was verified', async () => {
      const s = await fake({ tls: true });
      const verified = await runRedis(tlsCfg(s.port), { ca: testPki().ca }, opts());
      expect(verified.payload).toMatchObject({ tls: true, tls_verified: true });
      const unverified = await runRedis(cfg(s.port, { host: 'localhost', tls: true, reject_unauthorized: false }), {}, opts());
      expect(unverified.payload).toMatchObject({ tls: true, tls_verified: false });
      const id = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
      for (const r of [verified, unverified]) expect(AgentToServer.safeParse({ type: 'result', check_id: id, env_id: id, ok: r.ok, latency_ms: r.latency_ms, error: null, payload: r.payload }).success).toBe(true);
    });

    it.each(brokenCaSecrets())('a CA secret that is no certificate is a fault of the configuration: %s', async (_name, ca) => {
      const s = await fake({ tls: true });
      for (const verify of [true, false]) {
        const r = await runRedis(tlsCfg(s.port, { reject_unauthorized: verify }), { ca }, opts());
        expect(r.error).toEqual({ code: 'secret_invalid', params: { field: 'ca' } });
        expect(REDIS_CODE_SUBJECTS.secret_invalid).toBe('configuration');
      }
      expect(s.connections()).toBe(0);
    });

    it('verifies unless reject_unauthorized is false, and that is the only way to skip it', async () => {
      const s = await fake({ tls: true });
      expect((await runRedis(cfg(s.port, { host: 'wrong.example', tls: true, reject_unauthorized: false }), {}, opts())).error).toBeNull();
      expect((await runRedis(cfg(s.port, { host: 'wrong.example', tls: true }), {}, opts())).error?.code).toBe('tls_verify_failed');
      expect((await runRedis(cfg(s.port, { host: 'wrong.example', tls: true, reject_unauthorized: true }), {}, opts())).error?.code).toBe('tls_verify_failed');
    });

    it('a TLS config of the contract works: the server is verified by default', async () => {
      const s = await fake({ tls: true, password: PASSWORD });
      const good = await runRedis(tlsCfg(s.port, { password: { secret: 'r' } }), { ca: testPki().ca, password: PASSWORD }, opts());
      expect(good.error).toBeNull();
      expect(good.payload).toMatchObject({ tls: true, tls_version: 'TLSv1.3' });
    });

    it('sends nothing before the server is verified', async () => {
      const s = await fake({ tls: true });
      expect((await runRedis(cfg(s.port, { host: 'localhost', tls: true }), {}, opts())).error?.code).toBe('tls_verify_failed');
      expect((await runRedis(tlsCfg(s.port), { ca: testPki().otherCa }, opts())).error?.code).toBe('tls_verify_failed');
      expect((await runRedis(tlsCfg(s.port, { host: 'wrong.example' }), { ca: testPki().ca }, opts())).error?.code).toBe('tls_verify_failed');
      expect(s.commands).toEqual([]);
    });

    it('a server that speaks plain text is not a TLS server', async () => {
      const s = await fake();
      const r = await runRedis(tlsCfg(s.port), { ca: testPki().ca }, opts({ timeoutMs: 1500 }));
      expect(['tls_failed', 'timeout']).toContain(r.error?.code);
      expect(s.commands.map((command) => command[0])).not.toContain('PING');
      const refused = await raw('-ERR Protocol error: unauthenticated multibulk length\r\n');
      expect((await runRedis(tlsCfg(refused), { ca: testPki().ca }, opts())).error?.code).toBe('tls_failed');
    });

    it('honours the lowest TLS version of the options', async () => {
      const s = await fake({ tls: true, tlsMaxVersion: 'TLSv1.2' });
      expect((await runRedis(tlsCfg(s.port), { ca: testPki().ca }, opts())).payload?.tls_version).toBe('TLSv1.2');
      expect((await runRedis(tlsCfg(s.port), { ca: testPki().ca }, opts({ tlsMinVersion: 'TLSv1.3' }))).error?.code).toBe('tls_failed');
    });
  });

  describe('input fails closed', () => {
    const base = cfg(6379);
    const cases: [string, Record<string, unknown>][] = [
      ['host', { ...base, host: '' }],
      ['port', { ...base, port: -1 }],
      ['port', { ...base, port: 1.5 }],
      ['tls', { ...base, tls: undefined }],
      ['min_hit_rate', { ...base, min_hit_rate: Number.NaN }],
      ['min_hit_rate', { ...base, min_hit_rate: null }],
      ['min_hit_rate', { ...base, min_hit_rate: '90' }],
      ['min_hit_rate', { ...base, min_hit_rate: 0.9 }],
      ['min_hit_rate', { ...base, min_hit_rate: 101 }],
      ['min_hit_rate', { ...base, min_hit_rate: -1 }],
      ['max_mem_pct', { ...base, max_mem_pct: Number.POSITIVE_INFINITY }],
      ['max_mem_pct', { ...base, max_mem_pct: 101 }],
      ['password', { ...base, password: 'plain-text-password' }],
      // keys the contract does not have
      ['username', { ...base, username: 'u' }],
      ['username', { ...base, username: 'a b', password: { secret: 'r' } }],
      ['username', { ...base, username: 'a\u0085', password: { secret: 'r' } }],
      ['ca', { ...base, ca: { secret: 'c' } }],
      ['reject_unauthorized', { ...base, reject_unauthorized: 'false' }],
      ['config', { ...base, surprise: true }],
    ];
    it.each(cases)('rejects a bad %s', async (field, config) => {
      const r = await runRedis(config, {}, opts());
      expect(r.error?.code).toBe('config_invalid');
      expect(r.error?.params['field']).toBe(field);
      expect(JSON.stringify(r)).not.toContain('plain-text-password');
    });

    it('rejects options that are not given: no decision has a default', async () => {
      for (const key of ['noTraffic', 'unlimitedMemory', 'hitRateWindow'] as const) {
        const policy = { ...POLICY };
        Reflect.deleteProperty(policy, key);
        expect((await runRedis(base, {}, opts({ policy }))).error).toEqual({ code: 'options_invalid', params: { field: 'policy' } });
      }
      const without = { ...opts() };
      Reflect.deleteProperty(without, 'policy');
      expect((await runRedis(base, {}, without)).error?.code).toBe('options_invalid');
      const noTls = { ...opts() };
      Reflect.deleteProperty(noTls, 'tlsMinVersion');
      expect((await runRedis(base, {}, noTls)).error?.code).toBe('options_invalid');
    });
  });
});

describe('RedisGuard', () => {
  const asked = (kind: 'status' | 'bulk'): RedisGuard => {
    const guard = new RedisGuard();
    guard.expect(kind);
    guard.outgoing(Buffer.from('*1\r\n$4\r\nPING\r\n'));
    return guard;
  };

  it('lets one complete command out per write and nothing after it', () => {
    const asking = (): RedisGuard => {
      const guard = new RedisGuard();
      guard.expect('status');
      return guard;
    };
    const auth = '*2\r\n$4\r\nAUTH\r\n$6\r\nsecret\r\n';
    for (const after of ['*1\r\n$8\r\nFLUSHALL\r\n', '*3\r\n$6\r\nCONFIG\r\n$3\r\nSET\r\n$3\r\ndir\r\n', 'FLUSHALL\r\n', '*1\r\n$4\r\nPING\r\n', '\r\n', 'x']) {
      expect(() => asking().outgoing(Buffer.from(auth + after)), JSON.stringify(after)).toThrow('bad_response');
    }
    // a length that hides the next command inside the password, or that runs past the end of the write
    for (const text of ['*2\r\n$4\r\nAUTH\r\n$30\r\nsecret\r\n*1\r\n$8\r\nFLUSHALL\r\n', '*2\r\n$4\r\nAUTH\r\n$99\r\nsecret\r\n', '*2\r\n$4\r\nAUTH\r\n$5\r\nsecret\r\n', '*2\r\n$4\r\nAUTH\r\n$-1\r\n', '*2\r\n$4\r\nAUTH\r\n$06\r\nsecret\r\n', '*2\r\n$4\r\nAUTH\r\n$6\r\nsecretXY', '*02\r\n$4\r\nAUTH\r\n$6\r\nsecret\r\n', '*2\n$4\r\nAUTH\r\n$6\r\nsecret\r\n']) {
      expect(() => asking().outgoing(Buffer.from(text)), JSON.stringify(text)).toThrow('bad_response');
    }
    // a password that contains RESP is one argument and goes out
    const inside = 'x\r\n*1\r\n$8\r\nFLUSHALL\r\n';
    const wrapped = `*2\r\n$4\r\nAUTH\r\n$${inside.length}\r\n${inside}\r\n`;
    expect(asking().outgoing(Buffer.from(wrapped)).toString()).toBe(wrapped);
    expect(singleCommand(Buffer.from(auth))).toEqual({ name: 'auth', count: 2 });
    expect(singleCommand(Buffer.from(auth + 'x'))).toBeNull();
  });

  it('lets only AUTH, PING and INFO out, one at a time', () => {
    for (const command of ['*2\r\n$4\r\nAUTH\r\n$1\r\np\r\n', '*3\r\n$4\r\nauth\r\n$1\r\nu\r\n$1\r\np\r\n', '*1\r\n$4\r\nPING\r\n', '*1\r\n$4\r\ninfo\r\n']) {
      const guard = new RedisGuard();
      guard.expect('status');
      expect(guard.outgoing(Buffer.from(command)).toString()).toBe(command);
    }
    for (const text of ['*1\r\n$4\r\nAUTH\r\n', '*4\r\n$4\r\nAUTH\r\n', '*2\r\n$4\r\nPING\r\n$1\r\nx\r\n', '*3\r\n$4\r\nINFO\r\n', '*1\r\n$8\r\nFLUSHALL\r\n', '*2\r\n$4\r\nKEYS\r\n$1\r\n*\r\n', 'PING\r\n', '*3\r\n$4\r\nPING\r\n', '*2\r\n$4\r\nINFO\r\n', '']) {
      const guard = new RedisGuard();
      guard.expect('status');
      expect(() => guard.outgoing(Buffer.from(text)), text).toThrow('bad_response');
    }
    const guard = asked('status');
    expect(() => guard.outgoing(Buffer.from('*1\r\n$4\r\nPING\r\n'))).toThrow('bad_response');
    expect(() => new RedisGuard().outgoing(Buffer.from('*1\r\n$4\r\nPING\r\n'))).toThrow('bad_response');
  });

  it('delivers a reply only when it is complete, however it is cut', () => {
    const reply = redisBulk('used_memory:1\r\nmaxmemory:2\r\n');
    const guard = asked('bulk');
    const pieces = [...reply].flatMap((byte) => guard.incoming(Buffer.from([byte])));
    expect(pieces).toHaveLength(1);
    expect(Buffer.concat(pieces).equals(reply)).toBe(true);
  });

  it('refuses the announced size before a byte of it arrives', () => {
    expect(asked('bulk').incoming(Buffer.from(`$${MAX_INFO_BYTES}\r\n`))).toEqual([]);
    expect(() => asked('bulk').incoming(Buffer.from(`$${MAX_INFO_BYTES + 1}\r\n`))).toThrow('response_too_large');
    expect(() => asked('bulk').incoming(Buffer.from('$500000000\r\n'))).toThrow('response_too_large');
    expect(() => asked('bulk').incoming(Buffer.from('$12345678901\r\n'))).toThrow('bad_response');
  });

  it('accepts the largest INFO and nothing unasked before, with or after a reply', () => {
    const guard = asked('bulk');
    expect(guard.incoming(redisBulk('x'.repeat(MAX_INFO_BYTES)))).toHaveLength(1);
    expect(() => guard.incoming(Buffer.from('$-1\r\n'))).toThrow('bad_response');
    expect(() => asked('status').incoming(Buffer.from('+PONG\r\n$-1\r\n'))).toThrow('bad_response');
    expect(() => new RedisGuard().incoming(Buffer.from('+PONG\r\n'))).toThrow('bad_response');
    const failed = asked('status');
    failed.incoming(Buffer.from('-ERR x\r\n'));
    failed.expect('status');
    failed.outgoing(Buffer.from('*1\r\n$4\r\nPING\r\n'));
    expect(() => failed.incoming(Buffer.from('+OK\r\n'))).toThrow('bad_response');
  });

  it.each(['+a\rb\r\n', '+a\n', '+\n', '\n', '\r\n', '-ERR a\rb\r\n', '-ERR\n'])('refuses the line %j: the decoder would end it elsewhere', (line) => {
    expect(() => asked('status').incoming(Buffer.from(line))).toThrow('bad_response');
  });

  it.each(['$2\r\nabc\r\n', '$2\r\nab\n\r', '$02\r\nab\r\n', '$+2\r\nab\r\n', '$-1\r\n', '$\r\n', '$1e1\r\n', '$2\n'])('refuses the bulk %j', (bulk) => {
    expect(() => asked('bulk').incoming(Buffer.from(bulk))).toThrow('bad_response');
  });

  it('bounds the lines', () => {
    expect(() => asked('status').incoming(Buffer.from(`+${'x'.repeat(513)}`))).toThrow('response_too_large');
    expect(() => asked('status').incoming(Buffer.from(`+${'x'.repeat(513)}\r\n`))).toThrow('response_too_large');
    expect(() => asked('status').incoming(Buffer.from(`-${'x'.repeat(8193)}`))).toThrow('response_too_large');
    expect(asked('status').incoming(Buffer.from(`-${'x'.repeat(8190)}\r\n`))).toHaveLength(1);
  });

  it('refuses every other reply type', () => {
    for (const type of ':*_#,(!=%~>|.') for (const kind of ['status', 'bulk'] as const) expect(() => asked(kind).incoming(Buffer.from(`${type}1\r\n`)), type).toThrow('bad_response');
    expect(() => asked('status').incoming(Buffer.from('$0\r\n\r\n'))).toThrow('bad_response');
    expect(() => asked('bulk').incoming(Buffer.from('+OK\r\n'))).toThrow('bad_response');
  });
});
