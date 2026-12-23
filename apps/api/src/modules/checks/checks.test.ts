// Unit tests of the checks module: the SSRF defence of POST /checks/test with a fake network (DNS answers chosen by the test, a dialer
// that records every address it is asked for), the address rules of saving, secret references, SSL planning, not-running reasons.
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNetworkPolicy, type Dialer, type DnsQuery, systemClock, type HttpCheckResult } from '@dozor/checkers/cloud';
import { Secret as Hidden } from '@dozor/crypto/redact';
import type { StoredService } from '../services/store.ts';
// The worker's rule, to pin the API's mirror of it to the same answers (Q-86). Test code only: apps never import each other.
import { cleartextCredentials as workerCleartext } from '../../../../worker/src/checks/cleartext.ts';
import { CLEARTEXT_CREDENTIALS as WORKER_CLEARTEXT_RULE, K8S_RULES, KAFKA_RULES, NODE_RULES } from '../../../../worker/src/checks/rules.ts';
import type { CloudKind } from '../../../../worker/src/checks/task.ts';
import { normalisedBrokers } from './checks.controller.ts';
import { notRunningReason, runEnvIdsOf } from './not-running.ts';
import { loadServicesForReasons } from './store.ts';
import { MAX_AGENT_TEST_TIMEOUT_MS } from '@dozor/contracts/agent-protocol';
import { AGENT_TEST_WAIT_GRACE_MS } from '../agents/check-test.ts';
import {
  agentOfflineAnswer,
  agentTestAnswer,
  agentTestProbe,
  TEST_CAPS_GRACE_MS,
  TEST_MAX_TIMEOUT_MS,
  TEST_PROBE_CAPS,
  CLEARTEXT_CREDENTIALS,
  cleartextAnswer,
  cleartextCredentials,
  CLOUD_INFRA_RULES,
  cloudPolicy,
  guardedAddress,
  guardedApprove,
  infraToTestResponse,
  notFoundAnswer,
  type ProbeTools,
  runsFromTheCloud,
  runTest,
  type TestDraft,
  toTestResponse,
} from './probe.ts';
import { allowedTypes, assertLimitedMayUse, type ReferencedSecret, secretRefs } from './secrets.ts';
import { plannedSslChecks } from './ssl.ts';
import type { StoredCheck, Tenant } from './store.ts';
import { checkAddresses, checkTiming, normaliseHost, viaOf } from './validate.ts';
import { checkLabel, checkView } from './view.ts';

const PUBLIC_A = '93.184.216.34';
const PUBLIC_B = '93.184.216.35';

interface DnsRow {
  readonly a?: readonly string[];
  readonly aaaa?: readonly string[];
  readonly error?: string;
}
/** A DNS of the test: name -> A/AAAA answers or an error code (a function: the answer of the n-th question). Records the questions. */
function fakeDns(table: Readonly<Record<string, DnsRow | ((n: number) => DnsRow)>>) {
  const asked: string[] = [];
  const fail = (code: string): Promise<readonly string[]> => Promise.reject(Object.assign(new Error(code), { code }));
  const query = (q: DnsQuery): Promise<readonly string[]> => {
    asked.push(`${q.name}/${q.type}`);
    const entry = table[q.name];
    const row: DnsRow | undefined = typeof entry === 'function' ? entry(asked.filter((x) => x === `${q.name}/${q.type}`).length) : entry;
    if (row === undefined) return fail('ENOTFOUND');
    if (row.error !== undefined) return fail(row.error);
    const answer = q.type === 'A' ? row.a : q.type === 'AAAA' ? row.aaaa : undefined;
    return answer === undefined || answer.length === 0 ? fail('ENODATA') : Promise.resolve(answer);
  };
  return { dns: { query }, asked };
}

let server: Server;
let port = 0;
const dialled: string[] = [];
/** Dials the local server whatever address it is given, and records the address: the test sees what a real dial would reach. */
const recordingDialer: Dialer = {
  dial: ({ address }) =>
    new Promise<Socket>((resolve, reject) => {
      dialled.push(address);
      const socket = connect({ host: '127.0.0.1', port }, () => resolve(socket));
      socket.once('error', reject);
    }),
};

function tools(table: Parameters<typeof fakeDns>[0], families: ProbeTools['families'] = [4]): ProbeTools & { asked: string[] } {
  const { dns, asked } = fakeDns(table);
  return { dns, dialer: recordingDialer, clock: systemClock, policy: cloudPolicy(), families, asked };
}

const tcp = (host: string): TestDraft => ({ kind: 'tcp', config: { host, port: 443 }, env_id: '00000000-0000-4000-8000-000000000001', run_from: 'fra' });
const run = (t: ProbeTools, draft: TestDraft) => runTest(t, { draft, baseUrl: null, timeoutMs: 2000, secrets: new Map() });

beforeAll(async () => {
  server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  port = typeof address === 'object' && address !== null ? address.port : 0;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('POST /checks/test: SSRF', () => {
  const NOT_FOUND = notFoundAnswer([]);

  it('a name that does not exist and a name of an internal address answer the same, and nothing is dialled', async () => {
    dialled.length = 0;
    const t = tools({
      'internal.example.com': { a: ['10.0.0.5'] },
      'loop.example.com': { a: ['127.0.0.1'] },
      'meta.example.com': { a: ['169.254.169.254'] },
      'cgnat.example.com': { a: ['100.64.1.1'] },
      'mixed.example.com': { a: [PUBLIC_A, '192.168.1.1'] },
    });
    const missing = await run(t, tcp('missing.example.com'));
    expect(missing).toEqual(NOT_FOUND);
    for (const name of ['internal.example.com', 'loop.example.com', 'meta.example.com', 'cgnat.example.com', 'mixed.example.com']) {
      expect(JSON.stringify(await run(t, tcp(name))), name).toBe(JSON.stringify(missing));
    }
    expect(dialled).toEqual([]);
  });

  it('IP literals in every spelling (decimal, octal, hex, short, IPv4-mapped IPv6, 0.0.0.0, ::) answer like a missing name', async () => {
    dialled.length = 0;
    const t = tools({});
    const spellings = ['127.0.0.1', '2130706433', '0177.0.0.1', '0x7f.1', '127.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '0.0.0.0', '::', '::1', '::ffff:127.0.0.1', '[::ffff:7f00:1]', 'fe80::1', 'fd00::1', 'ff02::1'];
    for (const host of spellings) expect(await run(t, tcp(host)), host).toEqual(NOT_FOUND);
    expect(dialled).toEqual([]);
  });

  it('DNS rebinding: the name is resolved once and only the checked address is dialled', async () => {
    dialled.length = 0;
    // The first answer is public, every later one points inside: a second resolution would reach 127.0.0.1.
    const t = tools({ 'rebind.example.com': (n) => ({ a: n === 1 ? [PUBLIC_A] : ['127.0.0.1'] }) });
    const answer = await run(t, tcp('rebind.example.com'));
    expect(answer.ok).toBe(true);
    expect(dialled).toEqual([PUBLIC_A]);
    expect(t.asked.filter((q) => q === 'rebind.example.com/A')).toHaveLength(1);
  });

  it('a public name runs and its answer carries phases (the control: the fake network works)', async () => {
    dialled.length = 0;
    const answer = await run(tools({ 'ok.example.com': { a: [PUBLIC_B] } }), tcp('ok.example.com'));
    expect(answer).toMatchObject({ ok: true, error: null });
    expect(answer.phases.dns).not.toBeNull();
    expect(dialled).toEqual([PUBLIC_B]);
  });

  it('data checkers: a refused address and a missing name end in the same answer, both decided by the guard', async () => {
    const t = tools({ 'db.internal.example.com': { a: ['10.0.0.9'] } });
    const pg = (host: string): TestDraft => ({
      kind: 'postgres',
      config: { host, port: 5432, db: 'app', user: 'app', password: { secret: 'pg' }, ssl: true, reject_unauthorized: true },
      env_id: '00000000-0000-4000-8000-000000000001',
      run_from: 'fra',
    });
    const secrets = new Map([['pg', new Hidden('x')]]);
    const internal = await runTest(t, { draft: pg('db.internal.example.com'), baseUrl: null, timeoutMs: 2000, secrets });
    const missing = await runTest(t, { draft: pg('nothing.example.com'), baseUrl: null, timeoutMs: 2000, secrets });
    const literal = await runTest(t, { draft: pg('0177.0.0.1'), baseUrl: null, timeoutMs: 2000, secrets });
    expect(internal).toEqual(notFoundAnswer([]));
    expect(missing).toEqual(internal);
    // An octal spelling is refused by its form, the same for an internal and a public address: it says nothing about the network.
    const publicLiteral = await runTest(t, { draft: pg('0135.0270.0330.042'), baseUrl: null, timeoutMs: 2000, secrets });
    expect({ ...literal, latency_ms: 0 }).toEqual({ ...publicLiteral, latency_ms: 0 });
    // The data checkers connect on their own (not through the dialer of the tools): what proves the guard decided is that each name
    // went through its DNS exactly once (guardedAddress, whose refusals are tested below), and the literals never reached it.
    expect(t.asked).toEqual(['db.internal.example.com/A', 'nothing.example.com/A']);
  });

  it('a DNS check through a resolver at an internal address answers like a missing resolver name', async () => {
    dialled.length = 0;
    const t = tools({ 'ns.internal.example.com': { a: ['10.0.0.53'] }, 'example.com': { a: [PUBLIC_A] } });
    const dns = (resolver: string): TestDraft => ({ kind: 'dns', config: { name: 'example.com', type: 'A', resolver }, env_id: '00000000-0000-4000-8000-000000000001', run_from: 'fra' });
    const missing = await run(t, dns('ns.missing.example.com'));
    expect(missing).toEqual(NOT_FOUND);
    for (const resolver of ['ns.internal.example.com', '10.0.0.53', '127.0.0.1', '169.254.169.254', '::1']) {
      expect(await run(t, dns(resolver)), resolver).toEqual(missing);
    }
    // No question went to example.com: the forbidden resolvers were never asked.
    expect(t.asked.filter((q) => q.startsWith('example.com/'))).toEqual([]);
    expect(dialled).toEqual([]);
  });

  it('guardedAddress: only a checked address comes back; any forbidden answer refuses the whole name', async () => {
    const t = tools({ 'pub.example.com': { a: [PUBLIC_A] }, 'half.example.com': { a: [PUBLIC_A, '10.0.0.1'] } });
    const signal = new AbortController().signal;
    await expect(guardedAddress(t, 'pub.example.com', 5432, 1000, signal)).resolves.toBe(PUBLIC_A);
    await expect(guardedAddress(t, 'PUB.example.com.', 5432, 1000, signal)).resolves.toBe(PUBLIC_A);
    await expect(guardedAddress(t, 'half.example.com', 5432, 1000, signal)).rejects.toThrow('unreachable');
    await expect(guardedAddress(t, '[::ffff:10.0.0.1]', 5432, 1000, signal)).rejects.toThrow('unreachable');
    await expect(guardedAddress(t, PUBLIC_B, 5432, 1000, signal)).resolves.toBe(PUBLIC_B);
  });

  it('guardedAddress with IPv4 and IPv6: an internal AAAA refuses the name even beside a public A', async () => {
    const t = tools(
      {
        'v6.example.com': { a: [PUBLIC_A], aaaa: ['fd00::1'] },
        'loop6.example.com': { aaaa: ['::1'] },
        'mapped6.example.com': { aaaa: ['::ffff:10.0.0.1'] },
        'ok6.example.com': { a: [PUBLIC_A], aaaa: ['2606:2800:220:1:248:1893:25c8:1946'] },
      },
      [4, 6],
    );
    const signal = new AbortController().signal;
    for (const name of ['v6.example.com', 'loop6.example.com', 'mapped6.example.com', 'none6.example.com']) {
      await expect(guardedAddress(t, name, 5432, 1000, signal), name).rejects.toThrow('unreachable');
    }
    await expect(guardedAddress(t, 'ok6.example.com', 5432, 1000, signal)).resolves.toBe(PUBLIC_A);
    expect(t.asked).toContain('v6.example.com/AAAA');
  });

  it('a redirect to a refused address and a redirect to a missing name give the same answer', () => {
    const phases = { dns: 3, tcp: 4, tls: 5, ttfb: 6 };
    const refused: HttpCheckResult = { kind: 'refused', ok: false, reason: 'address_forbidden', hop: 1, error: { key: 'checks.net.address_forbidden', text: null, params: { hop: 1 } }, conditions: [] };
    const missing: HttpCheckResult = {
      kind: 'failed',
      ok: false,
      cause: 'network_error',
      code: 'ENOTFOUND',
      judgesTarget: true,
      error: { key: 'checks.net.error', text: 'ENOTFOUND', params: { code: 'ENOTFOUND' } },
      latencyMs: 41,
      phases,
      conditions: [{ kind: 'status', ok: null, expected: 200, actual: null }],
      hops: [{ status: 302, phases }],
    };
    const names = ['status', 'json_path'];
    expect(toTestResponse(refused, names)).toEqual(toTestResponse(missing, names));
    expect(toTestResponse(refused, names)).toEqual(notFoundAnswer(names));
  });

  it('another failure is shown as it is (not hidden as not found)', () => {
    const refused = toTestResponse({ kind: 'failed', ok: false, cause: 'network_error', code: 'ECONNREFUSED', judgesTarget: true, error: { key: 'checks.net.error', text: 'ECONNREFUSED', params: {} }, latencyMs: 3, phases: { dns: 1, tcp: null, tls: null, ttfb: null } }, []);
    expect(refused).toMatchObject({ ok: false, error: 'ECONNREFUSED', latency_ms: 3 });
  });
});

describe('POST /checks/test: kafka, k8s and node from the cloud (T-384)', () => {
  const ENV = '00000000-0000-4000-8000-000000000001';
  const NOT_FOUND = notFoundAnswer([]);
  const SECRET_VALUE = 's3cr3t-value-never-echoed';
  const kafka = (brokers: string[], over: Partial<Extract<TestDraft, { kind: 'kafka' }>['config']> = {}): TestDraft => ({
    kind: 'kafka',
    config: { brokers, tls: false, min_brokers: 1, groups: 'events-*', max_lag: 5000, ...over },
    env_id: ENV,
    run_from: 'fra',
  });
  const k8s = (apiUrl: string): TestDraft => ({
    kind: 'k8s',
    config: { api_url: apiUrl, token: { secret: 'kube' }, namespace: 'default', selector: 'app=api', min_ready_pct: 100, max_restarts_10m: 3 },
    env_id: ENV,
    run_from: 'fra',
  });
  const node = (url: string): TestDraft => ({ kind: 'node', config: { url, disk: [80, 95], mem: [85, 95], cpu: [90, 98] }, env_id: ENV, run_from: 'fra' });
  const secrets = new Map([
    ['kube', new Hidden(SECRET_VALUE)],
    ['login', new Hidden(`user:${SECRET_VALUE}`)],
  ]);
  const runIt = (t: ProbeTools, draft: TestDraft, timeoutMs = 2000, signal?: AbortSignal) =>
    runTest(t, { draft, baseUrl: null, timeoutMs, secrets, ...(signal === undefined ? {} : { signal }) });

  // A policy that lets the loopback through, so that the controls below reach a local server; the cloud policy never does.
  const loopback = (table: Parameters<typeof fakeDns>[0]): ProbeTools & { asked: string[] } => {
    const { dns, asked } = fakeDns(table);
    const policy = createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.0/8'] }, denyCidrs: [], ports: 'any' });
    return { dns, dialer: recordingDialer, clock: systemClock, policy, families: [4], asked };
  };

  // A TCP server that counts connections and closes each at once (it is no Kafka broker and no Kubernetes API).
  let closer: Server;
  let closerPort = 0;
  let accepted = 0;
  // A node-exporter of the test: its page is set by each test.
  let exporter: HttpServer;
  let exporterPort = 0;
  let page = '';
  let exporterHits = 0;
  let exporterStalls = false;
  const scrape = (diskAvail: number): string =>
    [
      'node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 1000',
      `node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} ${String(diskAvail)}`,
      'node_memory_MemTotal_bytes 1000',
      'node_memory_MemAvailable_bytes 500',
      'node_cpu_seconds_total{cpu="0",mode="user"} 100',
      'node_cpu_seconds_total{cpu="0",mode="idle"} 900',
      'node_boot_time_seconds 1.7e+09',
      '',
    ].join('\n');

  beforeAll(async () => {
    closer = createServer((socket) => {
      accepted += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => closer.listen(0, '127.0.0.1', resolve));
    const a = closer.address();
    closerPort = typeof a === 'object' && a !== null ? a.port : 0;
    exporter = createHttpServer((_request, response) => {
      exporterHits += 1;
      if (exporterStalls) return;
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end(page);
    });
    await new Promise<void>((resolve) => exporter.listen(0, '127.0.0.1', resolve));
    const b = exporter.address();
    exporterPort = typeof b === 'object' && b !== null ? b.port : 0;
  });
  afterAll(async () => {
    exporter.closeAllConnections();
    await new Promise<void>((resolve) => exporter.close(() => resolve()));
    await new Promise<void>((resolve) => closer.close(() => resolve()));
  });

  it('the brokers of a draft run and are audited as a run reads them; an IP address is refused from the cloud with its field', () => {
    expect(normalisedBrokers(['KAFKA.Example.COM.:09092', 'k2.example.com:9093'])).toEqual(['kafka.example.com:9092', 'k2.example.com:9093']);
    expect(() => normalisedBrokers(['k1.example.com:9092', '0177.0.0.1:9092'])).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'body.config.brokers.1' }));
    expect(() => normalisedBrokers(['[::1]:9092'])).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'body.config.brokers.0' }));
  });

  it('every kind the worker runs from the cloud is tested from the cloud; a heartbeat reaches nothing', () => {
    for (const kind of ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node']) expect(runsFromTheCloud(kind), kind).toBe(true);
    expect(runsFromTheCloud('heartbeat')).toBe(false);
  });

  it('an internal name, a missing name and an IP literal answer exactly like a missing name, for each kind, and nothing connects', async () => {
    accepted = 0;
    exporterHits = 0;
    const t = tools({
      'kafka.internal.example.com': { a: ['10.0.0.9'] },
      'k8s.internal.example.com': { a: ['192.168.1.1'] },
      'exporter.internal.example.com': { a: ['169.254.169.254'] },
      'mixed.example.com': { a: [PUBLIC_A, '127.0.0.1'] },
    });
    const drafts: [string, TestDraft][] = [
      ['kafka internal', kafka(['kafka.internal.example.com:9092'])],
      ['kafka mixed', kafka(['mixed.example.com:9092'])],
      ['kafka missing', kafka(['missing.example.com:9092'])],
      ['kafka literal', kafka(['10.0.0.1:9092'])],
      ['kafka v6 literal', kafka(['[::ffff:127.0.0.1]:9092'])],
      ['kafka second broker', kafka(['missing.example.com:9092', '169.254.169.254:9092'], { min_brokers: 2 })],
      ['k8s internal', k8s('https://k8s.internal.example.com')],
      ['k8s missing', k8s('https://missing.example.com:6443')],
      ['k8s literal', k8s('https://2130706433:6443')],
      ['node internal', node('https://exporter.internal.example.com/metrics')],
      ['node mixed', node('https://mixed.example.com:9100/metrics')],
      ['node literal', node('https://[::1]:9100/metrics')],
    ];
    for (const [name, draft] of drafts) expect(await runIt(t, draft), name).toEqual(NOT_FOUND);
    // An octal spelling is refused by its form (the controller refuses every IP literal from the cloud before this), the same for an
    // internal and a public address: it says nothing about the network.
    const octalInternal = await runIt(t, kafka(['0177.0.0.1:9092']));
    const octalPublic = await runIt(t, kafka(['0135.0270.0330.042:9092']));
    expect({ ...octalInternal, latency_ms: 0 }).toEqual({ ...octalPublic, latency_ms: 0 });
    expect(accepted).toBe(0);
    expect(exporterHits).toBe(0);
    // Every name went through the DNS of the probe, the literals never did.
    expect(new Set(t.asked)).toEqual(
      new Set(['kafka.internal.example.com/A', 'mixed.example.com/A', 'missing.example.com/A', 'k8s.internal.example.com/A', 'exporter.internal.example.com/A']),
    );
  });

  it('guardedApprove: a checked address, or a rejection (never null: null would tell a forbidden address from a missing name)', async () => {
    const t = tools({ 'pub.example.com': { a: [PUBLIC_A] }, 'in.example.com': { a: ['10.0.0.1'] } });
    const approve = guardedApprove(t, 1000);
    const signal = new AbortController().signal;
    await expect(approve({ host: 'pub.example.com', port: 9092 }, signal)).resolves.toBe(PUBLIC_A);
    await expect(approve({ host: 'in.example.com', port: 9092 }, signal)).rejects.toThrow('unreachable');
    await expect(approve({ host: 'none.example.com', port: 9092 }, signal)).rejects.toThrow('unreachable');
    await expect(approve({ host: '10.0.0.1', port: 9092 }, signal)).rejects.toThrow('unreachable');
    await expect(approve({ host: 'pub.example.com', port: 0 }, signal)).rejects.toThrow('unreachable');
  });

  it('node: a public exporter is scraped and its conditions are the assertions (the control: the run reaches the approved address)', async () => {
    exporterHits = 0;
    exporterStalls = false;
    const t = loopback({ 'exporter.example.com': { a: ['127.0.0.1'] } });
    page = scrape(500);
    const fine = await runIt(t, node(`http://exporter.example.com:${String(exporterPort)}/metrics`));
    expect(fine).toMatchObject({ ok: true, status: null, body_preview: null, error: null, assertions: [{ name: 'disk', ok: true }, { name: 'memory', ok: true }] });
    expect(fine.latency_ms).toEqual(expect.any(Number));
    // 90 % used is at or above the warning level 80: the run fails and says which condition.
    page = scrape(100);
    const full = await runIt(t, node(`http://exporter.example.com:${String(exporterPort)}/metrics`));
    expect(full).toMatchObject({ ok: false, error: null, assertions: [{ name: 'disk', ok: false }, { name: 'memory', ok: true }] });
    expect(exporterHits).toBe(2);
    expect(t.asked).toEqual(['exporter.example.com/A', 'exporter.example.com/A']);
  });

  it('node: an exporter that never answers ends in the timeout of the test; an aborted run ends at once', async () => {
    exporterStalls = true;
    try {
      const t = loopback({ 'exporter.example.com': { a: ['127.0.0.1'] } });
      const url = `http://exporter.example.com:${String(exporterPort)}/metrics`;
      expect(await runIt(t, node(url), 300)).toMatchObject({ ok: false, error: 'timeout', assertions: [] });
      const stop = new AbortController();
      const running = runIt(t, node(url), 5000, stop.signal);
      stop.abort();
      expect(await running).toMatchObject({ ok: false, error: 'aborted' });
    } finally {
      exporterStalls = false;
      exporter.closeAllConnections();
    }
  });

  it('kafka: a public broker is dialled (only at the approved address); what it answers is the error, not "not found"', async () => {
    accepted = 0;
    const t = loopback({ 'kafka.example.com': { a: ['127.0.0.1'] } });
    const answer = await runIt(t, kafka([`kafka.example.com:${String(closerPort)}`]));
    expect(accepted).toBeGreaterThan(0);
    expect(answer.ok).toBe(false);
    expect(answer.error).toBe('connection_closed');
  });

  it('kafka (Q-86): SASL without TLS is refused before anything connects, and the login never appears in the answer', async () => {
    accepted = 0;
    const t = loopback({ 'kafka.example.com': { a: ['127.0.0.1'] } });
    for (const sasl of ['plain', 'scram-sha-256', 'scram-sha-512'] as const) {
      const answer = await runIt(t, kafka([`kafka.example.com:${String(closerPort)}`], { sasl, auth: { secret: 'login' } }));
      expect(answer, sasl).toEqual(cleartextAnswer('auth'));
      expect(JSON.stringify(answer)).not.toContain(SECRET_VALUE);
    }
    expect(t.asked).toEqual([]);
    expect(accepted).toBe(0);
  });

  it('k8s: a public API server is dialled with TLS; the token never appears in the answer; a token without a value never runs', async () => {
    accepted = 0;
    const t = loopback({ 'k8s.example.com': { a: ['127.0.0.1'] } });
    const answer = await runIt(t, k8s(`https://k8s.example.com:${String(closerPort)}`));
    expect(accepted).toBeGreaterThan(0);
    expect(answer.ok).toBe(false);
    expect(answer.error).toBe('connection_closed');
    expect(JSON.stringify(answer)).not.toContain(SECRET_VALUE);
    accepted = 0;
    const without = await runTest(t, { draft: k8s(`https://k8s.example.com:${String(closerPort)}`), baseUrl: null, timeoutMs: 2000, secrets: new Map() });
    expect(without).toMatchObject({ ok: false, error: 'secret_missing' });
    expect(accepted).toBe(0);
  });

  it('infraToTestResponse: refused and unavailable addresses are "not found"; only codes and condition names leave; at most 50', () => {
    const base = { outcome: 'fail' as const, latencyMs: 12, conditions: [] };
    expect(infraToTestResponse({ ...base, error: { code: 'address_refused', params: { host: '10.0.0.1' } } })).toEqual(NOT_FOUND);
    expect(infraToTestResponse({ ...base, error: { code: 'address_unavailable', params: {} } })).toEqual(NOT_FOUND);
    const failed = infraToTestResponse({ ...base, error: { code: 'auth_failed', params: { user: 'admin', detail: SECRET_VALUE } } });
    expect(failed).toEqual({ ok: false, status: null, latency_ms: 12, phases: { dns: null, tcp: null, tls: null, ttfb: null }, body_preview: null, assertions: [], error: 'auth_failed' });
    const many = Array.from({ length: 60 }, (_, i) => ({ name: i === 0 ? 'x'.repeat(300) : `c${String(i)}`, level: 'ok' as const, reason: null, params: { secret: SECRET_VALUE } }));
    const capped = infraToTestResponse({ outcome: 'ok', latencyMs: 1, error: null, conditions: many });
    expect(capped.assertions).toHaveLength(50);
    expect(capped.assertions[0]?.name).toHaveLength(200);
    expect(JSON.stringify(capped)).not.toContain(SECRET_VALUE);
    // A condition that could not be judged is not ok, and neither is a run without data.
    const unknown = infraToTestResponse({ outcome: 'no_data', latencyMs: 1, error: null, conditions: [{ name: 'restarts', level: 'no_data', reason: 'history_incomplete', params: {} }] });
    expect(unknown).toMatchObject({ ok: false, error: null, assertions: [{ name: 'restarts', ok: false }] });
    expect(infraToTestResponse({ outcome: 'fail', latencyMs: 1, error: null, conditions: [{ name: 'lag', level: 'warning', reason: 'threshold', params: {} }] }).assertions).toEqual([{ name: 'lag', ok: false }]);
  });

  describe('Q-86 (interim: refuse): no credential crosses the internet in clear text, as in the worker', () => {
    const host = 'data.example.com';
    const postgres = (ssl: boolean): TestDraft => ({
      kind: 'postgres',
      config: { host, port: closerPort, db: 'app', user: 'app', password: { secret: 'pg' }, ssl, reject_unauthorized: true },
      env_id: ENV,
      run_from: 'fra',
    });
    const redis = (tls: boolean, password: boolean): TestDraft => ({
      kind: 'redis',
      config: { host, port: closerPort, tls, reject_unauthorized: true, ...(password ? { password: { secret: 'cache' } } : {}) },
      env_id: ENV,
      run_from: 'fra',
    });
    const rabbit = (scheme: 'http' | 'https'): TestDraft => ({
      kind: 'rabbitmq',
      config: { mgmt_url: `${scheme}://${host}:${String(closerPort)}`, auth: { secret: 'login' }, reject_unauthorized: true, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 },
      env_id: ENV,
      run_from: 'fra',
    });
    const withValues = new Map([
      ['pg', new Hidden(SECRET_VALUE)],
      ['cache', new Hidden(SECRET_VALUE)],
      ['login', new Hidden(`user:${SECRET_VALUE}`)],
    ]);
    const attempt = async (draft: TestDraft) => {
      accepted = 0;
      const t = loopback({ [host]: { a: ['127.0.0.1'] } });
      const answer = await runTest(t, { draft, baseUrl: null, timeoutMs: 2000, secrets: withValues });
      return { answer, asked: t.asked.length, accepted };
    };

    it('without TLS a password or login is refused before any name is resolved or anything connects; the value is never echoed', async () => {
      for (const [name, draft, field] of [
        ['postgres ssl false', postgres(false), 'password'],
        ['redis tls false with a password', redis(false, true), 'password'],
        ['rabbitmq http://', rabbit('http'), 'auth'],
      ] as const) {
        const { answer, asked, accepted: connected } = await attempt(draft);
        expect(answer, name).toEqual({ ok: false, status: null, latency_ms: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, body_preview: null, assertions: [], error: `cleartext_credentials (field=${field})` });
        expect(answer, name).toEqual(cleartextAnswer(field));
        expect({ asked, connected }, name).toEqual({ asked: 0, connected: 0 });
        expect(JSON.stringify(answer), name).not.toContain(SECRET_VALUE);
      }
    });

    it('with TLS, and Redis without a password, the run goes on: the name is resolved and the target reached', async () => {
      for (const [name, draft] of [
        ['postgres ssl true', postgres(true)],
        ['redis tls true with a password', redis(true, true)],
        ['redis tls false without a password', redis(false, false)],
        ['redis tls true without a password', redis(true, false)],
        ['rabbitmq https://', rabbit('https')],
      ] as const) {
        const { answer, asked, accepted: connected } = await attempt(draft);
        expect(answer.error ?? '', name).not.toContain('cleartext_credentials');
        expect(asked, name).toBe(1);
        expect(connected, name).toBeGreaterThan(0);
        expect(JSON.stringify(answer), name).not.toContain(SECRET_VALUE);
      }
    });

    it('fails closed like the worker: a postgres config without a password or ssl, a non-boolean flag, an address that is not https://', () => {
      expect(cleartextCredentials('postgres', { host, port: 5432, db: 'app', user: 'u' }, null)).toBe('password');
      expect(cleartextCredentials('postgres', { host, port: 5432, ssl: 'true', password: { secret: 'pg' } }, null)).toBe('password');
      expect(cleartextCredentials('redis', { host, port: 6379, password: { secret: 'r' } }, null)).toBe('password');
      expect(cleartextCredentials('redis', { host, port: 6379, password: { secret: 'r' }, tls: 1 }, null)).toBe('password');
      expect(cleartextCredentials('rabbitmq', { auth: { secret: 'mq' }, vhost: '/' }, null)).toBe('auth');
      expect(cleartextCredentials('rabbitmq', { auth: { secret: 'mq' }, mgmt_url: 'HTTPS://mq.example.com' }, null)).toBeNull();
      expect(cleartextCredentials('rabbitmq', { mgmt_url: 'http://mq.example.com' }, null)).toBeNull();
      expect(cleartextCredentials('postgres', 'not an object', null)).toBe('password');
      expect(cleartextCredentials('postgres', [], null)).toBe('password');
      expect(cleartextCredentials('heartbeat', { cron: '* * * * *' }, null)).toBeNull();
    });

    it('the rule of the API is the rule of the worker, case by case (both stay "refuse" until Q-86 is answered)', () => {
      expect(CLEARTEXT_CREDENTIALS).toBe('refuse');
      expect(WORKER_CLEARTEXT_RULE).toBe(CLEARTEXT_CREDENTIALS);
      // Q-59: a test judges as the saved check will run in the worker; Kafka PLAIN without TLS follows Q-86 in both.
      expect(CLOUD_INFRA_RULES.kafka).toEqual(KAFKA_RULES);
      expect(CLOUD_INFRA_RULES.k8s).toEqual(K8S_RULES);
      expect(CLOUD_INFRA_RULES.node).toEqual(NODE_RULES);
      expect(CLOUD_INFRA_RULES.kafka.allowPlainWithoutTls).toBe(CLEARTEXT_CREDENTIALS === 'allow');
      const secret = { secret: 's' };
      const cases: [CloudKind, unknown, string | null][] = [];
      for (const ssl of [true, false, 'true', 1, null, undefined]) cases.push(['postgres', { host, port: 5432, password: secret, ssl }, null]);
      for (const tls of [true, false, 'true', null, undefined]) {
        cases.push(['redis', { host, port: 6379, password: secret, tls }, null], ['redis', { host, port: 6379, tls }, null]);
        cases.push(['kafka', { brokers: ['k.example.com:9092'], sasl: 'plain', auth: secret, tls }, null], ['kafka', { brokers: ['k.example.com:9092'], tls }, null]);
      }
      for (const url of ['https://mq.example.com', 'HTTPS://mq.example.com', 'http://mq.example.com', 'ftp://mq.example.com', 'mq.example.com:15672', undefined, 5]) {
        cases.push(['rabbitmq', { mgmt_url: url, auth: secret }, null], ['rabbitmq', { mgmt_url: url }, null]);
      }
      const header = { method: 'GET', path: '/', headers: [{ k: 'Authorization', secret: 'api' }] };
      for (const base of ['https://api.example.com', 'HTTPS://api.example.com', 'http://api.example.com', 'ws://api.example.com', null]) {
        cases.push(['http', header, base], ['http', { ...header, headers: [{ k: 'X-Env', v: 'prod' }] }, base], ['http', { method: 'GET', path: '/' }, base]);
      }
      for (const kind of ['ssl', 'dns', 'tcp', 'k8s', 'node'] as const) cases.push([kind, { url: 'http://n.example.com', password: secret, auth: secret }, null]);
      for (const kind of ['postgres', 'redis', 'rabbitmq', 'kafka', 'http'] as const) cases.push([kind, 'not an object', null], [kind, null, null]);
      for (const [kind, config, base] of cases) {
        expect(cleartextCredentials(kind, config, base), `${kind} ${JSON.stringify(config)} ${String(base)}`).toBe(workerCleartext(kind, config, base));
      }
    });
  });
});

describe('saving: addresses', () => {
  it('cloud: a name only; IP addresses in any spelling and `_` are refused; names are normalised', () => {
    expect(normaliseHost('DB.Example.COM.', 'cloud')).toEqual({ ok: true, host: 'db.example.com', ip: null });
    for (const host of ['127.0.0.1', '2130706433', '0177.0.0.1', '0x7f.1', '93.184.216.34', '::1', '::ffff:127.0.0.1']) {
      expect(normaliseHost(host, 'cloud'), host).toEqual({ ok: false, reason: 'ip_literal' });
    }
    expect(normaliseHost('my_host.example.com', 'cloud')).toEqual({ ok: false, reason: 'invalid' });
    expect(normaliseHost('host.123', 'cloud')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('agent: an IP address is stored as the address its spelling means', () => {
    expect(normaliseHost('0177.0.0.1', 'agent')).toEqual({ ok: true, host: '127.0.0.1', ip: 4 });
    expect(normaliseHost('my_host.internal', 'agent')).toEqual({ ok: true, host: 'my_host.internal', ip: null });
    expect(checkAddresses('kafka', { brokers: ['0x7f.1:9092', '[::1]:09093'] }, 'agent')).toEqual({ brokers: ['127.0.0.1:9092', '[::1]:9093'] });
  });

  it('the via of a check: cloud as soon as one cloud location is listed', () => {
    expect(viaOf(['fra', 'agent:00000000-0000-4000-8000-000000000001'])).toBe('cloud');
    expect(viaOf(['agent:00000000-0000-4000-8000-000000000001'])).toBe('agent');
  });

  it('checkAddresses refuses with the field of the request', () => {
    expect(() => checkAddresses('tcp', { host: '10.0.0.1', port: 1 }, 'cloud')).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'body.config.host' }));
    expect(() => checkAddresses('node', { url: 'http://exporter.example.com' }, 'cloud')).toThrow(expect.objectContaining({ field: 'body.config.url' }));
    expect(checkAddresses('node', { url: 'http://10.0.0.1:9100' }, 'agent')).toEqual({ url: 'http://10.0.0.1:9100' });
  });

  it('timing: the timeout at most the interval (exactly the interval passes), min_locations at most the locations', () => {
    expect(() => checkTiming({ intervalS: 30, timeoutMs: 30_000, runFrom: ['fra'], minLocations: 1 })).not.toThrow();
    expect(() => checkTiming({ intervalS: 30, timeoutMs: 30_001, runFrom: ['fra'], minLocations: 1 })).toThrow(expect.objectContaining({ field: 'body.timeout_ms' }));
    expect(() => checkTiming({ intervalS: 30, timeoutMs: 5000, runFrom: ['fra'], minLocations: 2 })).toThrow(expect.objectContaining({ field: 'body.min_locations' }));
  });
});

describe('secret references', () => {
  it('finds top-level references and secret headers with their prefixes', () => {
    const refs = secretRefs({ password: { secret: 'pg' }, ca: { secret: 'ca' }, headers: [{ k: 'X-A', v: '1' }, { k: 'Authorization', secret: 'tok', prefix: 'Bearer ' }] });
    expect(refs).toEqual([
      { name: 'pg', field: 'password', path: 'body.config.password.secret', prefix: null },
      { name: 'ca', field: 'ca', path: 'body.config.ca.secret', prefix: null },
      { name: 'tok', field: 'header', path: 'body.config.headers.1.secret', prefix: 'Bearer ' },
    ]);
  });

  it('types: login for rabbitmq and kafka auth, token for k8s, ca_cert for ca, no CA as a credential', () => {
    expect(allowedTypes('rabbitmq', 'auth')).toEqual(['login']);
    expect(allowedTypes('kafka', 'auth')).toEqual(['login']);
    expect(allowedTypes('k8s', 'token')).toEqual(['token']);
    expect(allowedTypes('postgres', 'ca')).toEqual(['ca_cert']);
    expect(allowedTypes('postgres', 'password')).not.toContain('ca_cert');
    expect(allowedTypes('http', 'header')).not.toContain('ca_cert');
  });

  it('Q-58: a limited caller uses only secrets with a value of its own in every environment of the run', () => {
    const dev = 'd0000000-0000-4000-8000-000000000001';
    const prod = 'p0000000-0000-4000-8000-000000000001';
    const refs = secretRefs({ password: { secret: 'pg' } });
    const secret = (valueEnvIds: (string | null)[]): Map<string, ReferencedSecret> => new Map([['pg', { id: 's', name: 'pg', type: 'password', valueEnvIds }]]);
    expect(() => assertLimitedMayUse([dev], refs, secret([dev]), [dev])).not.toThrow();
    expect(() => assertLimitedMayUse([dev], refs, secret([null]), [dev])).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    expect(() => assertLimitedMayUse([dev], refs, secret([dev]), [dev, prod])).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    expect(() => assertLimitedMayUse([dev], refs, secret([dev]), [])).toThrow(expect.objectContaining({ code: 'env_scope_denied' }));
    expect(() => assertLimitedMayUse(null, refs, secret([null]), [dev])).not.toThrow();
    expect(() => assertLimitedMayUse([dev], refs, secret([null]), [dev], 'any')).not.toThrow();
  });
});

const E1 = 'e1000000-0000-4000-8000-000000000001';
const E2 = 'e2000000-0000-4000-8000-000000000002';
const E3 = 'e3000000-0000-4000-8000-000000000003';
const service = (envs: { envId: string; baseUrl: string | null; enabled?: boolean; addressVia?: 'cloud' | 'agent' }[]): StoredService => ({
  id: 's1',
  name: 'api',
  type: 'http',
  ownerTeam: null,
  managedBy: null,
  createdAt: new Date(0),
  envs: envs.map((e) => ({ envId: e.envId, baseUrl: e.baseUrl, enabled: e.enabled ?? true, addressVia: e.addressVia ?? 'cloud' })),
  deps: [],
});
const check = (over: Partial<StoredCheck>): StoredCheck => ({
  id: 'c1',
  serviceId: 's1',
  kind: 'http',
  config: { method: 'GET', path: '/health' },
  intervalS: 30,
  timeoutMs: 5000,
  severity: 'critical',
  runFrom: ['fra'],
  envIds: null,
  flapN: 2,
  flapM: 3,
  minLocations: 1,
  heartbeatTokenEnc: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

describe('SSL per https host', () => {
  it('one per unique host and port, in the environments where it is the address; http, disabled and existing hosts are skipped', () => {
    const svc = service([
      { envId: E1, baseUrl: 'https://api.example.com/v1' },
      { envId: E2, baseUrl: 'https://API.example.com' },
      { envId: E3, baseUrl: 'https://api.example.com:8443' },
    ]);
    expect(plannedSslChecks(svc, [E1, E2, E3], 'cloud', [])).toEqual([
      { host: 'api.example.com', port: 443, envIds: [E1, E2].sort() },
      { host: 'api.example.com', port: 8443, envIds: [E3] },
    ]);
    expect(plannedSslChecks(svc, [E1], 'cloud', [])).toEqual([{ host: 'api.example.com', port: 443, envIds: [E1] }]);
    const existing = check({ kind: 'ssl', config: { host: 'api.example.com', port: 443 } });
    expect(plannedSslChecks(svc, [E1, E2, E3], 'cloud', [existing])).toEqual([{ host: 'api.example.com', port: 8443, envIds: [E3] }]);
    const off = service([{ envId: E1, baseUrl: 'https://a.example.com', enabled: false }, { envId: E2, baseUrl: 'db.example.com:5432' }]);
    expect(plannedSslChecks(off, [E1, E2], 'cloud', [])).toEqual([]);
  });
});

describe('not running (Q-62)', () => {
  const agents = new Map([['a0000000-0000-4000-8000-00000000000a', { id: 'a0000000-0000-4000-8000-00000000000a', status: 'offline' as const }]]);
  const svc = service([{ envId: E1, baseUrl: null }, { envId: E2, baseUrl: null, enabled: false }]);

  it('no environment it can run in: its own list outside the service, all disabled, or archived', () => {
    expect(notRunningReason(check({}), svc, [E1, E2], agents)).toBeNull();
    expect(notRunningReason(check({ envIds: [E2] }), svc, [E1, E2], agents)).toBe('no_environments');
    expect(notRunningReason(check({}), svc, [E2], agents)).toBe('no_environments');
    expect(runEnvIdsOf({ envIds: null }, svc, [E1, E2])).toEqual([E1]);
  });

  it('agents only: removed, offline; a cloud location always runs; a heartbeat has no locations', () => {
    expect(notRunningReason(check({ runFrom: ['agent:b0000000-0000-4000-8000-00000000000b'] }), svc, [E1], agents)).toBe('agent_removed');
    expect(notRunningReason(check({ runFrom: ['agent:a0000000-0000-4000-8000-00000000000a'] }), svc, [E1], agents)).toBe('agent_offline');
    expect(notRunningReason(check({ runFrom: ['fra', 'agent:b0000000-0000-4000-8000-00000000000b'] }), svc, [E1], agents)).toBeNull();
    const online = new Map([['a0000000-0000-4000-8000-00000000000a', { id: 'a0000000-0000-4000-8000-00000000000a', status: 'online' as const }]]);
    expect(notRunningReason(check({ runFrom: ['agent:a0000000-0000-4000-8000-00000000000a'] }), svc, [E1], online)).toBeNull();
    expect(notRunningReason(check({ kind: 'heartbeat', runFrom: [] }), svc, [E1], agents)).toBeNull();
  });

  it('domain_revoked (T-353): a paused cloud run, after the environments, before the agents', () => {
    expect(notRunningReason(check({}), svc, [E1], agents, true)).toBe('domain_revoked');
    expect(notRunningReason(check({ runFrom: ['fra', 'agent:b0000000-0000-4000-8000-00000000000b'] }), svc, [E1], agents, true)).toBe('domain_revoked');
    expect(notRunningReason(check({ envIds: [E2] }), svc, [E1, E2], agents, true)).toBe('no_environments');
    expect(notRunningReason(check({}), svc, [E1], agents, false)).toBeNull();
  });
});

describe('not running: services are loaded in one statement', () => {
  it('one query for any number of services, only id, name and the environment flags; none for no services', async () => {
    const seen: { sql: string; values: readonly unknown[] }[] = [];
    const tenant = {
      orgId: 'o',
      query: (sql: string, values: readonly unknown[]) => {
        seen.push({ sql, values });
        return Promise.resolve([
          { id: 's1', name: 'api', envs: [{ env_id: 'e1', enabled: true }, { env_id: 'e2', enabled: false }] },
          { id: 's2', name: 'db', envs: [] },
        ]);
      },
    } as unknown as Tenant;
    expect([...(await loadServicesForReasons(tenant, []))]).toEqual([]);
    expect(seen).toHaveLength(0);
    const out = await loadServicesForReasons(tenant, ['s1', 's2', 's3']);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.values).toEqual(['o', ['s1', 's2', 's3']]);
    expect(seen[0]?.sql).not.toMatch(/base_url|owner_team|managed_by|select \*/i);
    expect(out.get('s1')).toEqual({ id: 's1', name: 'api', envs: [{ envId: 'e1', enabled: true }, { envId: 'e2', enabled: false }] });
    expect(out.get('s2')?.envs).toEqual([]);
    expect(out.has('s3')).toBe(false);
  });
});

describe('answers', () => {
  it('a limited reader sees only the environments in view of an own list; null stays null; a heartbeat never with a token', () => {
    expect(checkView(check({ envIds: [E1, E2] }), [E1])['env_ids']).toEqual([E1]);
    expect(checkView(check({ envIds: null }), [E1])['env_ids']).toBeNull();
    const config = { cron: '* * * * *', tz: 'UTC', grace_min: 15 };
    const hb = check({ kind: 'heartbeat', config, runFrom: [] });
    expect(checkView(hb, null)['config']).toEqual(config);
    expect(checkView(hb, null)).not.toHaveProperty('interval_s');
    // T-209: even a row that held one (the database refuses it) answers without the token; the row itself is not changed
    const odd = check({ kind: 'heartbeat', config: { ...config, token: 'dz_hb_x' }, runFrom: [] });
    expect(checkView(odd, null)['config']).toEqual(config);
    expect(JSON.stringify(checkView(odd, null))).not.toContain('dz_hb_x');
    expect(odd.config).toHaveProperty('token', 'dz_hb_x');
  });

  it('labels', () => {
    expect(checkLabel(check({}))).toBe('GET /health');
    expect(checkLabel(check({ kind: 'postgres', config: { host: 'db', port: 5432, db: 'app' } }))).toBe('postgres db:5432/app');
    expect(checkLabel(check({ kind: 'http', config: { method: 'GET', path: `/${'x'.repeat(500)}` } }))).toHaveLength(200);
  });
});

describe('POST /checks/test through an agent (T-410)', () => {
  const ORG = '0190a5b0-0000-7000-8000-0000000000b1';
  const AGENT = '0190a5b0-0000-7000-8000-0000000000a1';
  const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
  const request = { kind: 'tcp', config: { host: '10.0.0.5', port: 5432 }, envId: ENV, baseUrl: null, timeoutMs: 1000 };
  const answer = { ok: true, status: null, latency_ms: 3, phases: { dns: null, tcp: 3, tls: null, ttfb: null }, body_preview: null, assertions: [{ name: 'banner', ok: true }], error: null };

  it('the answer of the agent is the answer; every other outcome is a clear code, never ok', () => {
    expect(agentTestAnswer({ outcome: 'answer', answer })).toEqual(answer);
    const codes = (['unreachable', 'no_reply', 'timeout', 'busy', 'invalid', 'failed'] as const).map((outcome) => {
      const mapped = agentTestAnswer({ outcome });
      expect(mapped.ok).toBe(false);
      expect(mapped.latency_ms).toBeNull();
      return [outcome, mapped.error];
    });
    expect(codes).toEqual([
      ['unreachable', 'agent_offline'],
      ['no_reply', 'timeout'],
      ['timeout', 'timeout'],
      ['busy', 'busy'],
      ['invalid', 'unsupported'],
      ['failed', 'agent_error'],
    ]);
    expect(agentOfflineAnswer()).toMatchObject({ ok: false, error: 'agent_offline' });
  });

  it('runs with no transaction held under the test caps; the wait of the agents module ends before the caps would', async () => {
    const asked: unknown[] = [];
    const signals: AbortSignal[] = [];
    const commands = {
      test: (orgId: string, agentId: string, req: unknown, signal?: AbortSignal) => {
        asked.push([orgId, agentId, req]);
        if (signal !== undefined) signals.push(signal);
        return Promise.resolve({ outcome: 'answer' as const, answer });
      },
    };
    const run = agentTestProbe(commands, { orgId: ORG, agentId: AGENT, request });
    expect(run.settleIn).toBe('none');
    expect(run.caps).toMatchObject({ name: TEST_PROBE_CAPS.name, perCompany: TEST_PROBE_CAPS.perCompany, perCaller: TEST_PROBE_CAPS.perCaller, timeoutMs: 1000 + TEST_CAPS_GRACE_MS });
    const signal = new AbortController().signal;
    expect(await (await run.probeThen(signal))(null)).toEqual(answer);
    expect(asked).toEqual([[ORG, AGENT, request]]);
    expect(signals).toEqual([signal]);
    expect(await run.timedOut(null)).toMatchObject({ ok: false, error: 'timeout' });
    expect(AGENT_TEST_WAIT_GRACE_MS).toBeLessThan(TEST_CAPS_GRACE_MS);
  });

  it('refuses a time-out out of range before anything is asked', () => {
    const commands = { test: () => Promise.reject(new Error('never asked')) };
    for (const timeoutMs of [0, TEST_MAX_TIMEOUT_MS + 1, 1.5, Number.NaN]) {
      expect(() => agentTestProbe(commands, { orgId: ORG, agentId: AGENT, request: { ...request, timeoutMs } })).toThrow(RangeError);
    }
    expect(() => agentTestProbe(commands, { orgId: ORG, agentId: AGENT, request: { ...request, timeoutMs: TEST_MAX_TIMEOUT_MS } })).not.toThrow();
  });

  it('the longest test the API allows is the longest the agent protocol carries', () => {
    expect(TEST_MAX_TIMEOUT_MS).toBe(MAX_AGENT_TEST_TIMEOUT_MS);
  });

  it('brokers of a draft through an agent may be IP addresses; from the cloud they may not', () => {
    expect(normalisedBrokers(['10.0.0.5:9092', 'KAFKA.internal:9092'], 'agent')).toEqual(['10.0.0.5:9092', 'kafka.internal:9092']);
    expect(() => normalisedBrokers(['10.0.0.5:9092'])).toThrow(expect.objectContaining({ code: 'validation_failed' }));
  });
});
