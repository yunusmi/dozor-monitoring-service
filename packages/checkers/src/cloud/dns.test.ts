import { type RemoteInfo, type Socket as UdpSocket, createSocket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { type DnsCheckConfig, type DnsCheckOptions, parseResolver, runDnsCheck } from './dns.ts';
import { type DnsTransport, nodeDnsTransport } from './dns-transport.ts';
import { createNetworkPolicy } from './policy.ts';
import { CodeError, FakeDns, LOCAL, ManualClock, PUBLIC, makeEnv } from './testing/fakes.ts';
import type { ProbeEnv } from './types.ts';

const OPTIONS: DnsCheckOptions = { timeoutMs: 2000, defaultResolver: { kind: 'server', resolver: '9.9.9.9' }, cidrMatch: 'all', maxMsBound: 'inclusive' };
const CONFIG: DnsCheckConfig = { name: 'gateway.example.com', type: 'A', resolver: '1.1.1.1', expect_cidr: '84.201.0.0/16', max_ms: 300 };

const check = (
  zone: ConstructorParameters<typeof FakeDns>[0],
  config: object = {},
  options: object = {},
  env: Partial<ProbeEnv> = {},
) => runDnsCheck(makeEnv({ dns: new FakeDns(zone), ...env }), { ...CONFIG, ...config }, { ...OPTIONS, ...options });

// answers a DNS question with prepared records: just enough of the protocol for c-ares
type Records = readonly { readonly type: number; readonly data: Buffer }[];
const udp: UdpSocket[] = [];

function dnsServer(answer: (name: string, type: number, from: RemoteInfo) => { readonly rcode: number; readonly records: Records } | null): Promise<number> {
  const server = createSocket('udp4');
  udp.push(server);
  server.on('message', (message, from) => {
    let at = 12;
    const labels: string[] = [];
    for (let length = message[at] ?? 0; length > 0; length = message[at] ?? 0) {
      labels.push(message.toString('latin1', at + 1, at + 1 + length));
      at += length + 1;
    }
    const questionEnd = at + 5;
    const reply = answer(labels.join('.').toLowerCase(), message.readUInt16BE(at + 1), from);
    if (reply === null) return;
    const head = Buffer.alloc(12);
    message.copy(head, 0, 0, 2);
    head.writeUInt16BE(0x8180 | reply.rcode, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(reply.records.length, 6);
    const records = reply.records.map(({ type, data }) => {
      const prefix = Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 60, data.length >> 8, data.length & 0xff]);
      return Buffer.concat([prefix, data]);
    });
    server.send(Buffer.concat([head, message.subarray(12, questionEnd), ...records]), from.port, from.address);
  });
  return new Promise((resolve) => server.bind(0, '127.0.0.1', () => resolve(server.address().port)));
}

const wireName = (name: string): Buffer => Buffer.concat([...name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);

afterEach(async () => {
  await Promise.all(udp.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('answers', () => {
  it('asks the given resolver only and reports the answer', async () => {
    const dns = new FakeDns({ 'A gateway.example.com': ['84.201.147.22'] });
    const result = await runDnsCheck(makeEnv({ dns }), CONFIG, OPTIONS);
    expect(result).toMatchObject({
      kind: 'answer', ok: true, error: null, answers: ['84.201.147.22'], answersTotal: 1,
      conditions: [{ kind: 'expect_cidr', ok: true }, { kind: 'max_ms', ok: true }],
    });
    expect(dns.queries).toMatchObject([{ name: 'gateway.example.com', type: 'A', server: { address: '1.1.1.1', port: 53 } }]);
  });

  it.each([
    ['all', ['84.201.0.1', '84.201.255.255'], true], ['all', ['84.201.0.1', '84.202.0.1'], false], ['any', ['84.201.0.1', '84.202.0.1'], true], ['any', ['84.202.0.1'], false],
    ['all', ['84.201.0.1', 'gibberish'], false], ['all', ['::ffff:84.201.0.1'], false],
  ])('expect_cidr, %s of %j', async (cidrMatch, answers, ok) => {
    const result = await check({ 'A gateway.example.com': answers }, {}, { cidrMatch });
    expect(result).toMatchObject({ kind: 'answer', ok, error: ok ? null : { key: 'checks.dns.unexpected_answer', params: { expected: '84.201.0.0/16' } } });
  });

  it('expect_cidr of AAAA', async () => {
    const config = { type: 'AAAA', expect_cidr: '2a02:6b8::/32' };
    expect(await check({ 'AAAA gateway.example.com': ['2a02:6b8::1'] }, config)).toMatchObject({ ok: true });
    expect(await check({ 'AAAA gateway.example.com': ['2a02:6b9::1'] }, config)).toMatchObject({ ok: false });
  });

  it.each(['CNAME', 'MX', 'NS', 'TXT'])('%s', async (type) => {
    expect(await check({ [`${type} gateway.example.com`]: ['b', 'a'] }, { type, expect_cidr: undefined })).toMatchObject({ ok: true, answers: ['a', 'b'] });
  });

  it('private addresses in an answer are only reported, nothing connects to them', async () => {
    expect(await check({ 'A gateway.example.com': ['10.0.0.1'] }, { expect_cidr: '10.0.0.0/8' })).toMatchObject({ ok: true, answers: ['10.0.0.1'] });
  });

  it('a condition looks at all answers, the result shows a bounded part', async () => {
    const answers = [...Array.from({ length: 50 }, (_, i) => `84.201.1.${i + 100}`), '99.0.0.1'];
    const result = await check({ 'A gateway.example.com': answers });
    expect(result).toMatchObject({ kind: 'answer', ok: false, answersTotal: 51 });
    expect(result.kind === 'answer' && result.answers.length).toBe(20);
    const long = await check({ 'TXT gateway.example.com': [`x\x00${'y'.repeat(60_000)}`] }, { type: 'TXT', expect_cidr: undefined });
    expect(long.kind === 'answer' && long.answers).toEqual([`x${'y'.repeat(254)}`]);
  });

  it.each([
    ['inclusive', 300, true], ['inclusive', 301, false], ['strict', 299, true], ['strict', 300, false],
  ])('max_ms 300, %s, %i ms', async (maxMsBound, ms, ok) => {
    const clock = new ManualClock();
    const dns = { query: () => (clock.advance(ms), Promise.resolve(['84.201.1.1'])) };
    const result = await check({}, {}, { maxMsBound }, { clock, dns });
    expect(result).toMatchObject({ kind: 'answer', ok, latencyMs: ms, phases: { dns: ms }, error: ok ? null : { key: 'checks.dns.too_slow' } });
    expect(clock.pendingTimers).toBe(0);
  });

  it('the time of resolving the resolver itself does not count', async () => {
    const clock = new ManualClock();
    const zone = new FakeDns({ 'A dns.example.org': ['9.9.9.9'], 'A gateway.example.com': ['84.201.1.1'] });
    const dns: DnsTransport = { query: (q) => (clock.advance(q.server === null ? 100 : 7), zone.query(q)) };
    expect(await check({}, { resolver: 'dns.example.org', max_ms: 7 }, {}, { clock, dns })).toMatchObject({ ok: true, latencyMs: 7 });
    expect(zone.queries.at(-1)?.server).toEqual({ address: '9.9.9.9', port: 53 });
  });
});

describe('failures', () => {
  it.each(['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'EREFUSED', 'ECONNREFUSED', 'EBADRESP'])('%s', async (code) => {
    expect(await check({ 'A gateway.example.com': code })).toMatchObject({ kind: 'failed', ok: false, code, error: { text: code } });
  });

  it('an empty answer does not resolve', async () => {
    expect(await check({ 'A gateway.example.com': [] })).toMatchObject({ kind: 'failed', ok: false, code: 'ENODATA' });
  });

  it('a timeout, also when c-ares gives up first', async () => {
    const never = { query: () => new Promise<never>(() => undefined) };
    expect(await check({}, {}, { timeoutMs: 50 }, { dns: never })).toMatchObject({ kind: 'failed', cause: 'timeout', error: { text: 'timeout 50 ms' } });
    const gaveUp = { query: () => Promise.reject(new CodeError('ETIMEOUT')) };
    expect(await check({}, {}, {}, { dns: gaveUp })).toMatchObject({ kind: 'failed', cause: 'timeout', code: null, error: { key: 'checks.net.timeout', text: 'timeout 2000 ms' } });
  });

  it('a late answer is a timeout even if the timer has not fired', async () => {
    const clock = new ManualClock();
    const dns = { query: () => ((clock.now += 2000), Promise.resolve(['84.201.1.1'])) };
    expect(await check({}, { max_ms: 5000 }, {}, { clock, dns })).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  it('a cancelled check is not a failure', async () => {
    const controller = new AbortController();
    const never = { query: () => new Promise<never>(() => undefined) };
    setTimeout(() => controller.abort(), 20);
    expect(await check({}, {}, { signal: controller.signal }, { dns: never })).toEqual({ kind: 'cancelled' });
    const dns = new FakeDns({});
    expect(await check({}, {}, { signal: AbortSignal.abort() }, { dns })).toEqual({ kind: 'cancelled' });
    expect(dns.queries).toEqual([]);
  });
});

describe('optional parts of the contract', () => {
  it('without max_ms any time is fine', async () => {
    const clock = new ManualClock();
    const dns = { query: () => (clock.advance(1999), Promise.resolve(['84.201.1.1'])) };
    expect(await check({}, { max_ms: undefined }, {}, { clock, dns })).toMatchObject({ ok: true, conditions: [{ kind: 'expect_cidr' }] });
  });

  it('without a resolver the default one of the caller is asked', async () => {
    const dns = new FakeDns({ 'A gateway.example.com': ['84.201.1.1'] });
    expect(await check({}, { resolver: undefined }, {}, { dns })).toMatchObject({ ok: true });
    expect(dns.queries.map((q) => q.server)).toEqual([{ address: '9.9.9.9', port: 53 }]);
  });

  it('the default server is under the policy too', async () => {
    const options = { defaultResolver: { kind: 'server', resolver: '10.0.0.53' } };
    expect(await check({}, { resolver: undefined }, options)).toMatchObject({ kind: 'refused', reason: 'address_forbidden' });
  });

  it('the resolver of the machine only when the caller says so', async () => {
    const dns = new FakeDns({ 'A gateway.example.com': ['84.201.1.1'] });
    expect(await check({}, { resolver: undefined }, { defaultResolver: { kind: 'machine' } }, { dns })).toMatchObject({ ok: true });
    expect(dns.queries.map((q) => q.server)).toEqual([null]);
  });
});

describe('the resolver is under the same policy', () => {
  it.each<readonly [string, string]>([
    ['127.0.0.1', 'address_forbidden'], ['127.0.0.1:53', 'address_forbidden'], ['127.0.0.1:5353', 'port_forbidden'], ['10.0.0.2', 'address_forbidden'], ['169.254.169.253', 'address_forbidden'],
    ['2130706433', 'address_forbidden'], ['0x7f.1', 'address_forbidden'], ['::1', 'address_forbidden'], ['[::1]:53', 'address_forbidden'], ['::ffff:127.0.0.1', 'address_forbidden'],
    ['inner.example.org', 'address_forbidden'], ['mixed.example.org', 'address_forbidden'], ['1.1.1.1:22', 'port_forbidden'], ['dns.example.org:8080', 'port_forbidden'],
    ['', 'host_invalid'], ['1.1.1.1:0', 'host_invalid'], ['1.1.1.1:65536', 'host_invalid'], ['1.1.1.1:', 'host_invalid'], ['1.1.1.1:53:53', 'host_invalid'],
    ['https://dns.example.org/dns-query', 'host_invalid'], ['1.1.1.1,10.0.0.1', 'host_invalid'], ['1.1.1.1 10.0.0.1', 'host_invalid'], ['fe80::1%eth0', 'host_invalid'],
  ])('%j: %s', async (resolver, reason) => {
    const dns = new FakeDns({ 'A inner.example.org': ['10.0.0.1'], 'A mixed.example.org': ['9.9.9.9', '10.0.0.1'], 'A dns.example.org': ['9.9.9.9'], 'A gateway.example.com': ['84.201.1.1'] });
    const policy = createNetworkPolicy({ ...PUBLIC, ports: [53] });
    expect(await check({}, { resolver }, {}, { dns, policy })).toMatchObject({ kind: 'refused', ok: false, reason });
    expect(dns.queries.filter((q) => q.server !== null)).toEqual([]);
  });

  it('a resolver name is resolved once: rebinding has no effect', async () => {
    const dns = new FakeDns({ 'A dns.example.org': { sequence: [['9.9.9.9'], ['127.0.0.1']] }, 'A gateway.example.com': ['84.201.1.1'] });
    expect(await check({}, { resolver: 'dns.example.org' }, {}, { dns })).toMatchObject({ ok: true });
    expect(dns.queries.filter((q) => q.server !== null).map((q) => q.server)).toEqual([{ address: '9.9.9.9', port: 53 }]);
    expect(await check({}, { resolver: 'dns.example.org' }, {}, { dns })).toMatchObject({ kind: 'refused' });
  });

  it('reads addresses, names and ports', () => {
    expect(parseResolver('1.1.1.1')).toMatchObject({ host: { kind: 'ip' }, port: 53 });
    expect(parseResolver('1.1.1.1:5353')).toMatchObject({ host: { kind: 'ip' }, port: 5353 });
    expect(parseResolver('2606:4700:4700::1111')).toMatchObject({ host: { kind: 'ip', ip: { family: 6 } }, port: 53 });
    expect(parseResolver('[2606:4700:4700::1111]:5353')).toMatchObject({ host: { kind: 'ip', ip: { family: 6 } }, port: 5353 });
    expect(parseResolver('dns.example.org:5353')).toMatchObject({ host: { kind: 'name', name: 'dns.example.org' }, port: 5353 });
    expect(parseResolver('::1:53')).toMatchObject({ host: { kind: 'ip', ip: { value: 0x10053n } }, port: 53 });
    expect(parseResolver(null as unknown as string)).toBeNull();
  });

  it('only the families of the probe', async () => {
    expect(await check({}, { resolver: '2606:4700:4700::1111' }, {}, { families: [4] })).toMatchObject({ kind: 'refused', reason: 'config_invalid', error: { params: { issue: 'checks.config.address_family_unavailable' } } });
  });
});

describe('configuration', () => {
  it.each<readonly [string, object, object, string]>([
    ['an address as a name', { name: '1.1.1.1' }, {}, 'host_invalid'], ['a bad name', { name: 'a..b' }, {}, 'host_invalid'], ['no name', { name: undefined }, {}, 'host_invalid'],
    ['resolver null', { resolver: null }, {}, 'config_invalid'],
    ['default resolver', { resolver: undefined }, { defaultResolver: { kind: 'server', resolver: 'a b' } }, 'host_invalid'],
    ['unused default resolver', {}, { defaultResolver: { kind: 'server', resolver: 'a b' } }, 'config_invalid'],
    ['kind of the default resolver', {}, { defaultResolver: { kind: 'any' } }, 'config_invalid'],
    ['type', { type: 'ANY' }, {}, 'config_invalid'], ['lower case type', { type: 'a' }, {}, 'config_invalid'], ['cidr', { expect_cidr: '84.201.0.0' }, {}, 'config_invalid'],
    ['cidr with host bits', { expect_cidr: '84.201.1.1/16' }, {}, 'config_invalid'], ['cidr of another family', { expect_cidr: '2a02::/16' }, {}, 'config_invalid'],
    ['cidr null', { expect_cidr: null }, {}, 'config_invalid'], ['empty cidr', { expect_cidr: '' }, {}, 'config_invalid'],
    ['cidr for a type without addresses', { type: 'TXT' }, {}, 'config_invalid'], ['max_ms null', { max_ms: null }, {}, 'config_invalid'],
    ['max_ms NaN', { max_ms: Number.NaN }, {}, 'config_invalid'], ['max_ms zero', { max_ms: 0 }, {}, 'config_invalid'], ['max_ms as text', { max_ms: '300' }, {}, 'config_invalid'],
    ['timeout', {}, { timeoutMs: Number.NaN }, 'config_invalid'], ['cidrMatch', {}, { cidrMatch: undefined }, 'config_invalid'], ['maxMsBound', {}, { maxMsBound: undefined }, 'config_invalid'],
  ])('%s', async (_name, config, options, reason) => {
    const dns = new FakeDns({ 'A gateway.example.com': ['84.201.1.1'] });
    expect(await check({}, config, options, { dns })).toMatchObject({ kind: 'refused', ok: false, reason });
    expect(dns.queries).toEqual([]);
  });
});

describe('the real transport against a local server', () => {
  const env = () => makeEnv({ dns: nodeDnsTransport, policy: createNetworkPolicy(LOCAL) });

  it.each<readonly [string, number, Buffer, string]>([
    ['A', 1, Buffer.from([84, 201, 147, 22]), '84.201.147.22'],
    ['AAAA', 28, Buffer.from('2a0206b8000000000000000000000001', 'hex'), '2a02:6b8::1'],
    ['CNAME', 5, wireName('lb.example.net'), 'lb.example.net'],
    ['NS', 2, wireName('ns1.example.net'), 'ns1.example.net'],
    ['MX', 15, Buffer.concat([Buffer.from([0, 10]), wireName('mail.example.net')]), '10 mail.example.net'],
    ['TXT', 16, Buffer.concat([Buffer.from([3]), Buffer.from('v=s'), Buffer.from([2]), Buffer.from('pf')]), 'v=spf'],
  ])('%s', async (type, code, data, expected) => {
    const names: string[] = [];
    const port = await dnsServer((name, asked) => {
      names.push(name);
      return { rcode: 0, records: asked === code ? [{ type: code, data }] : [] };
    });
    const result = await runDnsCheck(env(), { name: 'gateway.example.com', type: type as 'A', resolver: `127.0.0.1:${port}`, max_ms: 2000 }, OPTIONS);
    expect(result).toMatchObject({ kind: 'answer', ok: true, answers: [expected] });
    expect(names).toEqual(['gateway.example.com']);
  });

  it.each([[3, 'ENOTFOUND'], [2, 'ESERVFAIL'], [0, 'ENODATA']])('rcode %i is %s', async (rcode, code) => {
    const names: string[] = [];
    const port = await dnsServer((name) => {
      names.push(name);
      return { rcode, records: [] };
    });
    const config = { name: 'nowhere.example.com', type: 'A', resolver: `127.0.0.1:${port}`, max_ms: 2000 } as const;
    expect(await runDnsCheck(env(), config, OPTIONS)).toMatchObject({ kind: 'failed', code });
    // no search domain is ever appended
    expect(new Set(names)).toEqual(new Set(['nowhere.example.com']));
  });

  it('a silent server is a timeout', async () => {
    const port = await dnsServer(() => null);
    const config = { name: 'gateway.example.com', type: 'A', resolver: `127.0.0.1:${port}`, max_ms: 2000 } as const;
    expect(await runDnsCheck(env(), config, { ...OPTIONS, timeoutMs: 300 })).toMatchObject({ kind: 'failed', cause: 'timeout', error: { text: 'timeout 300 ms' } });
  });

  it('every check asks again: no cache is shared', async () => {
    let asked = 0;
    const port = await dnsServer(() => {
      asked += 1;
      return { rcode: 0, records: [{ type: 1, data: Buffer.from([84, 201, 1, asked]) }] };
    });
    const config = { name: 'gateway.example.com', type: 'A', resolver: `127.0.0.1:${port}`, max_ms: 2000 } as const;
    expect(await runDnsCheck(env(), config, OPTIONS)).toMatchObject({ answers: ['84.201.1.1'] });
    expect(await runDnsCheck(env(), config, OPTIONS)).toMatchObject({ answers: ['84.201.1.2'] });
  });
});
