import type { Dialer, DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { TestCheckRequest } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { cloudProbeSettings, cloudProbeTools, DEFAULT_PROBE_RESOLVERS, guardedAddress, notFoundAnswer, publicResolverTransport, runTest } from './probe.ts';

const err = (code: string): Error => Object.assign(new Error(code), { code });
const live = (): AbortSignal => new AbortController().signal;
const servers = [
  { address: '8.8.8.8', port: 53 },
  { address: '9.9.9.9', port: 53 },
];

function scripted(steps: (() => Promise<readonly string[]>)[]): { transport: DnsTransport; asked: DnsQuery[] } {
  const asked: DnsQuery[] = [];
  return {
    asked,
    transport: {
      query: (query) => {
        asked.push(query);
        return steps.shift()?.() ?? Promise.reject(err('ENOTFOUND'));
      },
    },
  };
}

describe('cloud probe settings (T-203)', () => {
  it('defaults to the public resolvers and no deny list outside production', () => {
    expect(cloudProbeSettings({})).toEqual({ denyCidrs: [], resolvers: DEFAULT_PROBE_RESOLVERS });
  });

  it('does not start in production without the deny list of Dozor own addresses', () => {
    expect(() => cloudProbeSettings({ NODE_ENV: 'production' })).toThrow(/CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(() => cloudProbeSettings({ NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '  ' })).toThrow(/required/);
    expect(cloudProbeSettings({ NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24, 2001:db8::/32,203.0.113.0/24' }).denyCidrs).toEqual([
      '203.0.113.0/24',
      '2001:db8::/32',
    ]);
  });

  it.each(['10.0.0.0', '10.0.0.0/33', 'a,,b', 'x', 'x'.repeat(16_385)])('refuses the deny list %#', (value) => {
    expect(() => cloudProbeSettings({ CLOUD_PROBE_DENY_CIDRS: value })).toThrow(/^CLOUD_PROBE_DENY_CIDRS: /);
  });

  it('parses resolvers with and without ports', () => {
    expect(cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: '8.8.8.8, 9.9.9.9:5353, [2606:4700:4700::1111]:53, 2620:fe::fe' }).resolvers).toEqual([
      { address: '8.8.8.8', port: 53 },
      { address: '9.9.9.9', port: 5353 },
      { address: '2606:4700:4700::1111', port: 53 },
      { address: '2620:fe::fe', port: 53 },
    ]);
  });

  it.each([
    '10.0.0.1',
    '127.0.0.1',
    '192.168.1.1:53',
    '[::1]:53',
    '::ffff:10.0.0.1',
    '[8.8.8.8]:53',
    '8.8.8.8:0',
    '8.8.8.8:65536',
    '8.8.8.8:x',
    'dns.google',
    '0x08080808',
    '8.8.8.8,8.8.4.4,1.1.1.1,1.0.0.1,9.9.9.9',
  ])('refuses the resolver list %s (internal, malformed, a name, too many)', (value) => {
    expect(() => cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: value })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
  });

  it('refuses a resolver inside the deny list, the default one too', () => {
    expect(() => cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: '8.8.8.8', CLOUD_PROBE_DENY_CIDRS: '8.8.8.0/24' })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
    expect(() => cloudProbeSettings({ CLOUD_PROBE_DENY_CIDRS: '1.0.0.0/8' })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
  });

  it('refuses Dozor own public addresses, as an IP literal and as an answer of a name', async () => {
    // a public range (not a documentation one, which the policy refuses anyway): only the deny list refuses it
    const open = cloudProbeTools({});
    await expect(guardedAddress(open, '93.184.216.7', 443, 1000, live())).resolves.toBe('93.184.216.7');
    const tools = cloudProbeTools({ CLOUD_PROBE_DENY_CIDRS: '93.184.216.0/24' });
    await expect(guardedAddress(tools, '93.184.216.7', 443, 1000, live())).rejects.toThrow('unreachable');
    const { transport } = scripted([() => Promise.resolve(['93.184.216.9'])]);
    await expect(guardedAddress({ ...open, dns: transport, families: [4] }, 'status.example.org', 443, 1000, live())).resolves.toBe('93.184.216.9');
    const again = scripted([() => Promise.resolve(['93.184.216.9'])]);
    await expect(guardedAddress({ ...tools, dns: again.transport, families: [4] }, 'status.example.org', 443, 1000, live())).rejects.toThrow('unreachable');
  });

  it('an HTTP test run to a name of Dozor own addresses answers exactly like a name that does not exist, and dials nothing', async () => {
    const dialled: string[] = [];
    const dialer: Dialer = {
      dial: ({ address }) => {
        dialled.push(address);
        return Promise.reject(err('ECONNREFUSED'));
      },
    };
    const dns: DnsTransport = {
      query: (query) => (query.name === 'status.example.org' && query.type === 'A' ? Promise.resolve(['93.184.216.9']) : Promise.reject(err('ENOTFOUND'))),
    };
    const draft = TestCheckRequest.parse({
      kind: 'http',
      config: { method: 'GET', path: '/health', expect: { status: 200 } },
      env_id: '00000000-0000-4000-8000-000000000001',
      run_from: 'fra',
    });
    const tools = { ...cloudProbeTools({ CLOUD_PROBE_DENY_CIDRS: '93.184.216.0/24' }), dns, dialer, families: [4] as const };
    const answer = (baseUrl: string) => runTest(tools, { draft, baseUrl, timeoutMs: 2000, secrets: new Map() });
    const own = await answer('https://status.example.org');
    const missing = await answer('https://missing.example.org');
    expect(own).toEqual(notFoundAnswer(['status']));
    expect(own).toEqual(missing);
    expect(dialled).toEqual([]);
  });
});

describe('publicResolverTransport', () => {
  it('sends a query without a server to the first public resolver, never to the machine', async () => {
    const { transport, asked } = scripted([() => Promise.resolve(['93.184.216.34'])]);
    const dns = publicResolverTransport(servers, transport, () => 0);
    await expect(dns.query({ name: 'example.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['93.184.216.34']);
    expect(asked.map((q) => q.server)).toEqual([servers[0]]);
  });

  it('tries the next resolver on a failure, within what is left of the time (the first one gets its share)', async () => {
    let clock = 0;
    const { transport, asked } = scripted([
      () => {
        clock += 300;
        return Promise.reject(err('ESERVFAIL'));
      },
      () => Promise.resolve(['1.2.3.4']),
    ]);
    const dns = publicResolverTransport(servers, transport, () => clock);
    await expect(dns.query({ name: 'x.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['1.2.3.4']);
    expect(asked.map((q) => [q.server, q.timeoutMs])).toEqual([
      [servers[0], 500],
      [servers[1], 700],
    ]);
  });

  it.each(['ENOTFOUND', 'ENODATA'])('does not ask another resolver after %s', async (code) => {
    const { transport, asked } = scripted([() => Promise.reject(err(code))]);
    await expect(publicResolverTransport(servers, transport, () => 0).query({ name: 'internal.corp', type: 'A', server: null, timeoutMs: 1000, signal: live() })).rejects.toMatchObject({ code });
    expect(asked).toHaveLength(1);
  });

  it('stops when the time is spent and answers the last failure when all fail', async () => {
    let clock = 0;
    const slow = scripted([
      () => {
        clock += 1000;
        return Promise.reject(err('ETIMEOUT'));
      },
    ]);
    await expect(publicResolverTransport(servers, slow.transport, () => clock).query({ name: 's.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    expect(slow.asked).toHaveLength(1);
    const refused = scripted([() => Promise.reject(err('ECONNREFUSED')), () => Promise.reject(err('EREFUSED'))]);
    await expect(publicResolverTransport(servers, refused.transport, () => 0).query({ name: 'y.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).rejects.toMatchObject({ code: 'EREFUSED' });
  });

  it('asks nobody with a NaN or spent time-out or an aborted run', async () => {
    const { transport, asked } = scripted([]);
    const dns = publicResolverTransport(servers, transport, () => 0);
    const aborted = new AbortController();
    aborted.abort();
    for (const [timeoutMs, signal] of [[Number.NaN, live()], [0, live()], [1000, aborted.signal]] as const) {
      await expect(dns.query({ name: 'y.org', type: 'A', server: null, timeoutMs, signal })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    }
    expect(asked).toEqual([]);
  });

  it('passes a query that names its server (a DNS check resolver judged by the checker) unchanged', async () => {
    const { transport, asked } = scripted([() => Promise.resolve(['5.6.7.8'])]);
    const own = { address: '208.67.222.222', port: 53 };
    await publicResolverTransport(servers, transport, () => 0).query({ name: 'z.org', type: 'A', server: own, timeoutMs: 1000, signal: live() });
    expect(asked[0]?.server).toEqual(own);
  });

  it('needs 1 to 4 resolvers', () => {
    expect(() => publicResolverTransport([])).toThrow(RangeError);
    expect(() => publicResolverTransport([...servers, ...servers, ...servers])).toThrow(RangeError);
  });
});
