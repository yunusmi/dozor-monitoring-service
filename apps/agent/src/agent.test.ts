import { rootCertificates } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckResult, TestResult } from '@dozor/contracts/agent-protocol';
import { Agent } from './agent.ts';
import type { RunContext, RunOutput } from './checks/runners.ts';
import { Connection, trustedAuthorities, WINDOW_BYTES, WINDOW_COUNT } from './connection/connection.ts';
import { createLogger } from './log/log.ts';
import { Secret } from './log/redaction.ts';
import { ResultBuffer } from './results/buffer.ts';
import type { Settings } from './settings.ts';
import { startGateway, type FakeGateway } from './testing/gateway.ts';

const TOKEN = `dz_agent_${'Zz9Yy8Xx7W'.repeat(4)}abcdefghi`;
const CHECK = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const fast = { baseMs: 50, maxMs: 400, stableMs: 10_000 };
const timings = { heartbeatMs: 200, pongTimeoutMs: 2000, handshakeTimeoutMs: 2000 };

let gateway: FakeGateway | null = null;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await gateway?.close();
  gateway = null;
});

function logs() {
  const lines: string[] = [];
  const log = createLogger({ sink: (l) => lines.push(l), secrets: () => [TOKEN], level: 'debug' });
  return { lines, log, events: () => lines.map((l) => (JSON.parse(l) as { event: string }).event) };
}

function settings(g: FakeGateway, extra: Partial<Settings> = {}): Settings {
  return {
    url: g.url,
    token: new Secret(TOKEN),
    name: 'agent-test',
    serverCa: g.ca,
    allowCidrs: ['10.0.0.0/8'],
    denyCidrs: [],
    discovery: null,
    memoryMb: 512,
    logLevel: 'debug',
    ...extra,
  };
}

const tcpCheck = { id: CHECK, kind: 'tcp', env_ids: [ENV], targets: [{ env_id: ENV, base_url: null }], interval_s: 3600, timeout_ms: 1000, config: { host: 'db.internal', port: 5432 } };
const okRun = (): Promise<RunOutput> =>
  Promise.resolve({ raw: { family: 'cloud', kind: 'tcp', result: { kind: 'connected', ok: true, error: null, latencyMs: 3, phases: { dns: 1, tcp: 2, tls: null, ttfb: null }, banner: null } }, state: null, dial: null });

function connection(g: FakeGateway, buffer: ResultBuffer, log = logs().log, ca: string | null = g.ca) {
  const c = new Connection({
    url: g.url,
    token: new Secret(TOKEN),
    ca,
    buffer,
    hello: () => ({ type: 'hello', version: '0.0.0', hostname: 'h', networks: [] }),
    onMessage: () => undefined,
    log,
    backoff: fast,
    timings,
    random: () => 1,
  });
  cleanups.push(() => c.stop());
  return c;
}

describe('connection', () => {
  it('connects out with the token in the Authorization header only, over verified TLS, and says hello', async () => {
    gateway = await startGateway();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }));
    c.start();
    await gateway.waitFor(() => gateway?.connections[0]?.messages.length === 1);
    const first = gateway.last();
    expect(first.authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.path).toBe('/agent');
    expect(first.messages[0]).toMatchObject({ type: 'hello', hostname: 'h' });
    await gateway.waitFor(() => first.messages.some((m) => (m as { type: string }).type === 'heartbeat'));
  });

  it('refuses a server whose certificate it cannot verify, whatever NODE_TLS_REJECT_UNAUTHORIZED says', async () => {
    gateway = await startGateway();
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    cleanups.push(() => (before === undefined ? delete process.env.NODE_TLS_REJECT_UNAUTHORIZED : (process.env.NODE_TLS_REJECT_UNAUTHORIZED = before)));
    const { log, events } = logs();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }), log, gateway.otherCa);
    c.start();
    await gateway.waitFor(() => events().includes('connection.error'));
    expect(gateway.connections).toHaveLength(0);
    expect(c.connects).toBe(0);
  });

  it('only connects to wss://', () => {
    const buffer = new ResultBuffer({ maxCount: 1, maxBytes: 100 });
    expect(() => new Connection({ url: 'ws://127.0.0.1:1/agent', token: new Secret(TOKEN), ca: null, buffer, hello: () => ({ type: 'heartbeat' }), onMessage: () => undefined, log: logs().log })).toThrow();
    expect(() => new Connection({ url: `wss://127.0.0.1:1/agent?token=${TOKEN}`, token: new Secret(TOKEN), ca: null, buffer, hello: () => ({ type: 'heartbeat' }), onMessage: () => undefined, log: logs().log })).toThrow();
  });

  it('reconnects with growing delays while connections do not last', async () => {
    gateway = await startGateway();
    const { log, lines } = logs();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }), log);
    c.start();
    for (let i = 1; i <= 4; i += 1) {
      await gateway.waitFor(() => (gateway?.connections.length ?? 0) >= i);
      gateway.last().socket.terminate();
    }
    await gateway.waitFor(() => lines.filter((l) => l.includes('connection.closed')).length >= 4);
    const delays = lines.filter((l) => l.includes('connection.closed')).map((l) => (JSON.parse(l) as { retry_in_ms: number }).retry_in_ms);
    expect(delays.slice(0, 4)).toEqual([50, 100, 200, 400]);
  });

  it('a refused token: the longest delay, logged without the token', async () => {
    gateway = await startGateway();
    gateway.refuseWith = 401;
    const { log, lines, events } = logs();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }), log);
    c.start();
    await gateway.waitFor(() => events().includes('connection.closed'));
    expect(events()).toContain('connection.token_refused');
    expect(lines.find((l) => l.includes('connection.closed'))).toContain('"retry_in_ms":400');
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines.join('\n')).not.toContain(TOKEN.slice(9));
  });

  it('removes results only after the server acknowledged them; sends them again after a lost connection', async () => {
    gateway = await startGateway();
    gateway.autoPong = false;
    const buffer = new ResultBuffer({ maxCount: 10, maxBytes: 10_000 });
    const c = connection(gateway, buffer);
    buffer.push('{"type":"heartbeat"}');
    c.start();
    await gateway.waitFor(() => (gateway?.connections[0]?.messages.length ?? 0) >= 2);
    expect(buffer.size).toBe(1);
    gateway.last().socket.terminate();
    gateway.autoPong = true;
    await gateway.waitFor(() => (gateway?.connections.length ?? 0) >= 2 && buffer.size === 0);
    expect(gateway.last().messages.filter((m) => (m as { type: string }).type === 'heartbeat').length).toBeGreaterThanOrEqual(1);
  });

  it('a flood of results while pongs are withheld: the window bounds batches, scans and timers', async () => {
    gateway = await startGateway();
    gateway.autoPong = false;
    const buffer = new ResultBuffer({ maxCount: 20_000, maxBytes: 32 * 1024 * 1024 });
    const c = connection(gateway, buffer);
    c.start();
    await gateway.waitFor(() => (gateway?.connections[0]?.messages.length ?? 0) >= 1);
    const takes = vi.spyOn(buffer, 'take');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const flood = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        buffer.push('{"type":"heartbeat"}');
        c.flush();
      }
    };
    // results that come one by one go one by one, until the window is full
    flood(WINDOW_COUNT);
    expect(buffer.inFlight).toBe(WINDOW_COUNT);
    expect(takes.mock.calls.length).toBeLessThanOrEqual(WINDOW_COUNT);
    takes.mockClear();
    flood(4500);
    const timersSet = timers.mock.calls.length;
    timers.mockRestore();
    expect(buffer.inFlight).toBe(WINDOW_COUNT);
    expect(buffer.pending).toBe(4500);
    // a full window takes nothing more and sets no timer: the next pong flushes
    expect(takes.mock.calls.length).toBe(0);
    expect(timersSet).toBeLessThanOrEqual(1);
    gateway.autoPong = true;
    await gateway.waitFor(() => buffer.size === 0, 15_000);
  });

  it('bounds the bytes in flight, not only one batch', async () => {
    gateway = await startGateway();
    gateway.autoPong = false;
    const buffer = new ResultBuffer({ maxCount: 100, maxBytes: 32 * 1024 * 1024 });
    const big = JSON.stringify({ type: 'heartbeat', pad: 'x'.repeat(1024 * 1024) });
    for (let i = 0; i < 10; i += 1) buffer.push(big);
    const c = connection(gateway, buffer);
    c.start();
    const results = () => (gateway?.connections[0]?.messages ?? []).filter((m) => 'pad' in (m as object)).length;
    await gateway.waitFor(() => results() >= 4, 10_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(buffer.inFlightBytes).toBeLessThanOrEqual(WINDOW_BYTES + Buffer.byteLength(big));
    expect(buffer.inFlight).toBeLessThan(10);
    // at most the window plus one result went out
    expect(results()).toBe(buffer.inFlight);
    expect(results()).toBeLessThanOrEqual(Math.floor(WINDOW_BYTES / Buffer.byteLength(big)) + 1);
  });

  it('an extra authority is trusted besides the public roots, not instead of them', async () => {
    expect(trustedAuthorities('EXTRA')).toEqual([...rootCertificates, 'EXTRA']);
    expect(rootCertificates.length).toBeGreaterThan(50);
    // and the extra one alone is enough for a server of a custom authority (no public server on loopback in tests)
    gateway = await startGateway();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }));
    c.start();
    await gateway.waitFor(() => c.connects === 1);
  });

  it('refuses a frame of the server above the bound', async () => {
    gateway = await startGateway();
    const { log, events } = logs();
    const c = connection(gateway, new ResultBuffer({ maxCount: 10, maxBytes: 10_000 }), log);
    c.start();
    await gateway.waitFor(() => gateway?.connections.length === 1);
    gateway.last().socket.send('x'.repeat(16 * 1024 * 1024 + 1));
    await gateway.waitFor(() => events().includes('connection.closed'), 15_000);
  });
});

describe('agent', () => {
  async function started(extra: Partial<Settings> = {}, run: (c: RunContext) => Promise<RunOutput> = okRun, more: Partial<ConstructorParameters<typeof Agent>[1]> = {}) {
    gateway = await startGateway();
    const l = logs();
    const agent = new Agent(settings(gateway, extra), { log: l.log, run, backoff: fast, timings, random: () => 1, networks: () => ['10.0.4.0/24'], ...more });
    cleanups.push(() => agent.stop());
    agent.start();
    await gateway.waitFor(() => (gateway?.connections[0]?.messages.length ?? 0) >= 1);
    return { agent, ...l, g: gateway };
  }

  it('runs the checks of config.sync and sends results that pass the contract, with their own time', async () => {
    const { g, agent } = await started();
    g.last().socket.send(JSON.stringify({ type: 'config.sync', checks: [tcpCheck, { ...tcpCheck, id: 'x', kind: 'nope' }], secrets_needed: [] }));
    await g.waitFor(() => agent.scheduler.size === 1);
    g.last().socket.send(JSON.stringify({ type: 'check.run_now', check_id: CHECK }));
    await g.waitFor(() => g.last().messages.some((m) => (m as { type: string }).type === 'result'));
    const result = g.last().messages.find((m) => (m as { type: string }).type === 'result');
    expect(CheckResult.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ check_id: CHECK, env_id: ENV, ok: true, payload: { outcome: 'ok', kind: 'tcp' } });
    expect(Date.parse((result as { payload: { at: string } }).payload.at)).toBeLessThanOrEqual(Date.now());
    await g.waitFor(() => agent.buffer.size === 0);
  });

  it('answers check.test with test.result of the same request id, sends no result and keeps nothing of the draft', async () => {
    const { g, agent } = await started();
    const request = '33333333-3333-4333-8333-333333333333';
    g.last().socket.send(JSON.stringify({ type: 'check.test', request_id: request, check: { ...tcpCheck, id: request, interval_s: 60 } }));
    g.last().socket.send(JSON.stringify({ type: 'check.test', request_id: CHECK, check: { ...tcpCheck, kind: 'mysql' } }));
    const answers = (): { type: string; request_id?: string; error?: unknown }[] => g.last().messages.filter((m): m is { type: string } => (m as { type: string }).type === 'test.result');
    await g.waitFor(() => answers().length === 2);
    expect(TestResult.safeParse(answers().find((m) => m.request_id === request)).success).toBe(true);
    expect(answers().find((m) => m.request_id === request)).toMatchObject({ ok: true, error: null });
    expect(answers().find((m) => m.request_id === CHECK)).toMatchObject({ ok: false, error: 'unsupported' });
    expect(g.last().messages.some((m) => (m as { type: string }).type === 'result')).toBe(false);
    expect(agent.scheduler.size).toBe(0);
    expect(agent.buffer.size).toBe(0);
  });

  it('keeps secrets only in memory and only while a check needs them', async () => {
    const pg = { ...tcpCheck, kind: 'postgres', config: { host: 'db.internal', port: 5432, db: 'app', user: 'u', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true } };
    const { g, agent, lines } = await started({}, okRun, { acceptSecretDelivery: true });
    g.last().socket.send(JSON.stringify({ type: 'config.sync', checks: [pg], secrets_needed: [{ name: 'pg', env_id: null }] }));
    await g.waitFor(() => agent.scheduler.size === 1);
    g.last().socket.send(JSON.stringify({ type: 'secrets.deliver', secrets: [{ name: 'pg', env_id: null, value: 'pg-secret-value' }, { name: 'other', env_id: null, value: 'other-value' }] }));
    await g.waitFor(() => agent.secrets.size === 1);
    expect(agent.secrets.get('pg', ENV)).toBe('pg-secret-value');
    g.last().socket.send(JSON.stringify({ type: 'config.sync', checks: [], secrets_needed: [] }));
    await g.waitFor(() => agent.secrets.size === 0 && agent.scheduler.size === 0);
    expect(lines.join('\n')).not.toContain('pg-secret-value');
  });

  it('refuses secrets.deliver while the contract has not decided it', async () => {
    const { g, agent, events } = await started();
    g.last().socket.send(JSON.stringify({ type: 'secrets.deliver', secrets: [{ name: 'pg', env_id: null, value: 'value-1234' }] }));
    await g.waitFor(() => events().includes('protocol.refused'));
    expect(agent.secrets.size).toBe(0);
  });

  it('stops cleanly: aborts runs within the bound, flushes results, closes with 1001', async () => {
    let abortedRun = false;
    const slow = (c: RunContext): Promise<RunOutput> =>
      new Promise((resolve) => {
        c.signal.addEventListener('abort', () => {
          abortedRun = true;
          resolve({ raw: { family: 'data', kind: 'redis', subjects: {}, result: { ok: false, latency_ms: 1, error: { code: 'aborted', params: {} }, payload: null } }, state: null, dial: null });
        });
      });
    const { g, agent } = await started({}, slow, { stopAbortGraceMs: 500, stopFlushMs: 1000 });
    g.last().socket.send(JSON.stringify({ type: 'config.sync', checks: [tcpCheck], secrets_needed: [] }));
    await g.waitFor(() => agent.scheduler.size === 1);
    g.last().socket.send(JSON.stringify({ type: 'check.run_now', check_id: CHECK }));
    await g.waitFor(() => agent.scheduler.runningCount === 1);
    agent.buffer.push('{"type":"heartbeat"}');
    const closed = new Promise<number>((resolve) => g.last().socket.once('close', (code: number) => resolve(code)));
    const report = await agent.stop();
    expect(abortedRun).toBe(true);
    expect(report).toEqual({ stillRunning: 0, unsent: 0 });
    expect(await closed).toBe(1001);
    // the aborted run sent nothing
    expect(g.last().messages.some((m) => (m as { type: string }).type === 'result')).toBe(false);
  });

  it('discovers nothing and sends nothing without consent', async () => {
    let probes = 0;
    const { g } = await started({}, okRun, { discoveryProbe: () => (probes++, Promise.resolve(true)) });
    await new Promise((r) => setTimeout(r, 300));
    expect(probes).toBe(0);
    expect(g.last().messages.some((m) => (m as { type: string }).type === 'discover.result')).toBe(false);
  });

  it('with consent: probes only allowed addresses of the named networks and sends discover.result', async () => {
    const probed: string[] = [];
    const { g } = await started({ discovery: { cidrs: ['10.0.4.0/30', '192.168.0.0/30'] } }, okRun, {
      discoveryProbe: (address, port) => (probed.push(`${address}:${port}`), Promise.resolve(address === '10.0.4.1' && port === 5432)),
    });
    await g.waitFor(() => g.last().messages.some((m) => (m as { type: string }).type === 'discover.result'));
    // Older servers validate hello as a strict object. Even one extra key breaks reconnects.
    expect(Object.keys(g.last().messages[0] as object).sort()).toEqual(['hostname', 'networks', 'type', 'version']);
    expect(g.last().messages[0]).toMatchObject({ type: 'hello', version: '0.0.0' });
    expect(g.last().messages.find((m) => (m as { type: string }).type === 'discover.result')).toEqual({ type: 'discover.result', items: [{ kind: 'postgres', host: '10.0.4.1', port: 5432 }] });
    // 192.168.0.0/30 is not in DOZOR_ALLOW_CIDRS: never touched
    expect(probed.some((p) => p.startsWith('192.168.'))).toBe(false);
    expect(probed.filter((p) => p.startsWith('10.0.4.'))).toHaveLength(20);
  });

  it('discover.result stays until a pong acknowledges it and goes again after a reconnect', async () => {
    gateway = await startGateway();
    gateway.autoPong = false;
    const l = logs();
    const agent = new Agent(settings(gateway, { discovery: { cidrs: ['10.0.4.0/30'] } }), {
      log: l.log,
      run: okRun,
      backoff: fast,
      timings,
      random: () => 1,
      networks: () => [],
      discoveryProbe: (address, port) => Promise.resolve(address === '10.0.4.1' && port === 6379),
    });
    cleanups.push(() => agent.stop());
    agent.start();
    const g = gateway;
    const discovered = (i: number) => (g.connections[i]?.messages ?? []).some((m) => (m as { type: string }).type === 'discover.result');
    await g.waitFor(() => discovered(0));
    expect(agent.buffer.size).toBe(1);
    g.last().socket.terminate();
    g.autoPong = true;
    await g.waitFor(() => discovered(1));
    await g.waitFor(() => agent.buffer.size === 0);
  });
});
