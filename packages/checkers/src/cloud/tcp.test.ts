import type { Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeDialer } from './dialer.ts';
import { createNetworkPolicy } from './policy.ts';
import { type TcpCheckConfig, type TcpCheckOptions, runTcpCheck } from './tcp.ts';
import { FakeDns, LOCAL, ManualClock, MapDialer, PUBLIC, WWW, listenRaw, makeEnv, openConnections, stopServers, waitFor } from './testing/fakes.ts';

const OPTIONS: TcpCheckOptions = { timeoutMs: 1500 };
const CONFIG: TcpCheckConfig = { host: 'smtp.example.com', port: 587 };

async function check(onConnection: (socket: Socket) => void, config: object = {}, options: object = {}) {
  const port = await listenRaw(onConnection);
  const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:587`]: port }), dns: new FakeDns({ 'A smtp.example.com': [WWW] }) });
  return runTcpCheck(env, { ...CONFIG, ...config }, { ...OPTIONS, ...options });
}

afterEach(stopServers);

describe('connect', () => {
  it('reports the time and closes the connection', async () => {
    const result = await check((socket) => void socket.resume());
    expect(result).toMatchObject({ kind: 'connected', ok: true, error: null, banner: null, phases: { tls: null, ttfb: null } });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  it('the time is the resolution plus the connection', async () => {
    const clock = new ManualClock();
    const port = await listenRaw(() => undefined);
    const inner = new MapDialer({ [`${WWW}:587`]: port });
    const dns = new FakeDns({ 'A smtp.example.com': [WWW] });
    const env = makeEnv({
      clock,
      dns: { query: (q) => (q.type === 'A' && clock.advance(7), dns.query(q)) },
      dialer: { dial: async (t) => inner.dial(t).then((socket) => (clock.advance(17), socket)) },
    });
    expect(await runTcpCheck(env, CONFIG, OPTIONS)).toMatchObject({ latencyMs: 24, phases: { dns: 7, tcp: 17 } });
    expect(clock.pendingTimers).toBe(0);
    expect(await runTcpCheck(env, CONFIG, { timeoutMs: 25 })).toMatchObject({ kind: 'connected', ok: true });
    expect(await runTcpCheck(env, CONFIG, { timeoutMs: 24 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  it('a refused connection, a name that does not resolve, a silent host', async () => {
    const env = makeEnv({ dialer: new MapDialer({}), dns: new FakeDns({ 'A smtp.example.com': [WWW] }) });
    expect(await runTcpCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'failed', ok: false, code: 'ECONNREFUSED', error: { text: 'ECONNREFUSED' } });
    expect(await runTcpCheck(env, { ...CONFIG, host: 'nowhere.example.com' }, OPTIONS)).toMatchObject({ kind: 'failed', error: { text: 'ENOTFOUND' } });
    const silent = { ...env, dialer: { dial: () => new Promise<never>(() => undefined) } };
    expect(await runTcpCheck(silent, CONFIG, { timeoutMs: 50 })).toMatchObject({ kind: 'failed', cause: 'timeout', error: { text: 'timeout 50 ms' } });
  });

  it('works with the real dialer under an explicit policy', async () => {
    const port = await listenRaw(() => undefined);
    const env = makeEnv({ policy: createNetworkPolicy(LOCAL), dialer: nodeDialer });
    expect(await runTcpCheck(env, { host: '127.0.0.1', port }, OPTIONS)).toMatchObject({ kind: 'connected', ok: true, phases: { dns: null } });
  });
});

describe('banner', () => {
  it.each([
    ['220', '220 smtp ready\r\n', true], ['220 smtp', '220 smtp', true], ['220', '421 busy\r\n', false], ['220', '22', false], ['220', '', false], ['220', '22x', false],
    ['.*', 'abc', false], ['^220', '220 x', false], ['привет', 'привет, мир', true],
  ])('expects %j, gets %j', async (banner, sent, ok) => {
    const result = await check((socket) => void socket.end(sent), { banner });
    expect(result).toMatchObject({ kind: 'connected', ok, banner: { ok }, error: ok ? null : { key: 'checks.tcp.banner_mismatch' } });
  });

  it('may come in pieces', async () => {
    const result = await check(
      (socket) => {
        socket.write('2');
        setTimeout(() => socket.write('2'), 30);
        setTimeout(() => socket.write('0 hi'), 60);
      },
      { banner: '220' },
    );
    expect(result).toMatchObject({ kind: 'connected', ok: true, banner: { received: '220' } });
  });

  // The clock of the check stands still, so nothing but the decision itself can end these checks.
  async function withoutTime(onConnection: (socket: Socket) => void, banner: string) {
    const clock = new ManualClock();
    const port = await listenRaw(onConnection);
    const env = makeEnv({ clock, dialer: new MapDialer({ [`${WWW}:587`]: port }), dns: new FakeDns({ 'A smtp.example.com': [WWW] }) });
    const result = await runTcpCheck(env, { ...CONFIG, banner }, OPTIONS);
    expect(clock.pendingTimers).toBe(0);
    return result;
  }

  it('a wrong beginning decides at once, without waiting for the rest', async () => {
    expect(await withoutTime((socket) => void socket.write('5'), '220')).toMatchObject({ ok: false, banner: { received: '5' } });
  });

  it('reads no more than the prefix from an endless server', async () => {
    let stopped = false;
    const result = await withoutTime((socket) => {
      const send = (): void => {
        if (!socket.destroyed) socket.write('x'.repeat(4096), () => setImmediate(send));
      };
      socket.on('close', () => (stopped = true));
      send();
    }, 'xxxx');
    expect(result).toMatchObject({ ok: true, banner: { received: 'xxxx' } });
    await waitFor(() => stopped && openConnections() === 0, 'the server sees the end');
  });

  it('may be as long as the contract allows, also in letters of two bytes', async () => {
    const banner = 'я'.repeat(512);
    expect(await check((socket) => void socket.end(`${banner} and more`), { banner })).toMatchObject({ kind: 'connected', ok: true });
    expect(await check((socket) => void socket.end(`${banner.slice(1)}x`), { banner })).toMatchObject({ kind: 'connected', ok: false });
  });

  it('a silent server is a timeout, a dripping one too', async () => {
    expect(await check(() => undefined, { banner: '220' }, { timeoutMs: 100 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
    const drip = await check(
      (socket) => {
        const timer = setInterval(() => socket.write('x'), 20);
        socket.on('close', () => clearInterval(timer));
      },
      { banner: 'x'.repeat(256) },
      { timeoutMs: 150 },
    );
    expect(drip).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  it('a reset is a network error', async () => {
    const result = await check((socket) => void setTimeout(() => socket.resetAndDestroy(), 30), { banner: '220' });
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error', code: 'ECONNRESET' });
  });

  it('is shown without control characters', async () => {
    const result = await check((socket) => void socket.end('2\x1b[31m\x00'), { banner: '22345678' });
    expect(result).toMatchObject({ kind: 'connected', ok: false, banner: { received: '2[31m' } });
  });

  it.each([['empty', ''], ['513 characters', 'x'.repeat(513)], ['not text', 220], ['a pattern', /220/], ['null', null]])(
    'a banner that is %s is refused',
    async (_name, banner) => {
      expect(await check(() => undefined, { banner })).toMatchObject({ kind: 'refused', ok: false, reason: 'config_invalid' });
    },
  );

  it('a cancelled check is not a failure', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect(await check((socket) => void socket.resume(), { banner: '220' }, { signal: controller.signal })).toEqual({ kind: 'cancelled' });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });
});

describe('SSRF guard', () => {
  it.each<readonly [string, object, string]>([
    ['loopback', { host: '127.0.0.1' }, 'address_forbidden'], ['metadata', { host: '169.254.169.254' }, 'address_forbidden'], ['octal', { host: '0177.0.0.1' }, 'address_forbidden'],
    ['IPv6 loopback', { host: '::1' }, 'address_forbidden'], ['a name of the inner network', { host: 'inner.example.com' }, 'address_forbidden'],
    ['credentials', { host: 'u@smtp.example.com' }, 'host_invalid'], ['no host', { host: null }, 'host_invalid'],
    ['a forbidden port', { port: 6379 }, 'port_forbidden'], ['port zero', { port: 0 }, 'config_invalid'], ['port 65536', { port: 65536 }, 'config_invalid'],
    ['port NaN', { port: Number.NaN }, 'config_invalid'], ['no port', { port: undefined }, 'config_invalid'],
  ])('%s', async (_name, config, reason) => {
    const dialer = new MapDialer({});
    const env = makeEnv({ dialer, policy: createNetworkPolicy({ ...PUBLIC, ports: [587] }), dns: new FakeDns({ 'A inner.example.com': ['10.0.0.1'] }) });
    expect(await runTcpCheck(env, { ...CONFIG, ...config }, OPTIONS)).toMatchObject({ kind: 'refused', ok: false, reason });
    expect(dialer.dialled).toEqual([]);
  });

  it('rebinding: one resolution, the checked address is dialled', async () => {
    const port = await listenRaw(() => undefined);
    const dialer = new MapDialer({ [`${WWW}:587`]: port });
    const env = makeEnv({ dialer, dns: new FakeDns({ 'A smtp.example.com': { sequence: [[WWW], ['10.0.0.1']] } }) });
    expect(await runTcpCheck(env, CONFIG, OPTIONS)).toMatchObject({ ok: true });
    expect(dialer.dialled).toEqual([`${WWW}:587`]);
    expect(await runTcpCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'refused' });
  });

  it.each([0, -1, Number.NaN, 1.5, 600_001, '1000', undefined])('the timeout %j is refused', async (timeoutMs) => {
    expect(await runTcpCheck(makeEnv(), CONFIG, { timeoutMs } as TcpCheckOptions)).toMatchObject({ kind: 'refused', reason: 'config_invalid' });
  });
});
