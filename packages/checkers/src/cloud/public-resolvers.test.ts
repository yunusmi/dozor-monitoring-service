import { describe, expect, it } from 'vitest';
import type { DnsQuery, DnsTransport } from './dns-transport.ts';
import {
  CloudProbeSettingsError,
  cloudPolicySpec,
  cloudProbeSettings,
  DEFAULT_PROBE_RESOLVERS,
  denyCidrsFrom,
  publicResolverTransport,
  resolversFrom,
} from './public-resolvers.ts';
import { parseIp } from './ip.ts';
import { createNetworkPolicy, NetworkPolicy } from './policy.ts';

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

describe('cloud probe settings', () => {
  it('defaults to the public resolvers and no deny list outside production', () => {
    expect(cloudProbeSettings({})).toEqual({ denyCidrs: [], resolvers: DEFAULT_PROBE_RESOLVERS });
    expect(cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: '  ', CLOUD_PROBE_DENY_CIDRS: '' })).toEqual({ denyCidrs: [], resolvers: DEFAULT_PROBE_RESOLVERS });
    expect(DEFAULT_PROBE_RESOLVERS).toEqual([
      { address: '1.1.1.1', port: 53 },
      { address: '1.0.0.1', port: 53 },
    ]);
  });

  it('does not start in production without the deny list of Dozor own addresses', () => {
    expect(() => cloudProbeSettings({ NODE_ENV: 'production' })).toThrow(/CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(() => cloudProbeSettings({ NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '  ' })).toThrow(CloudProbeSettingsError);
    expect(cloudProbeSettings({ NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24, 2001:db8::/32,203.0.113.0/24' }).denyCidrs).toEqual([
      '203.0.113.0/24',
      '2001:db8::/32',
    ]);
    // only production requires it
    expect(cloudProbeSettings({ NODE_ENV: 'development' }).denyCidrs).toEqual([]);
  });

  it.each(['10.0.0.0', '10.0.0.0/33', 'a,,b', 'x', 'x'.repeat(16_385), Array.from({ length: 257 }, (_, i) => `203.0.${String(i % 256)}.0/24`).join(',')])(
    'refuses the deny list %#, naming the variable and never the value',
    (value) => {
      let thrown: unknown;
      try {
        denyCidrsFrom({ CLOUD_PROBE_DENY_CIDRS: value });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CloudProbeSettingsError);
      expect(thrown).toMatchObject({ variable: 'CLOUD_PROBE_DENY_CIDRS', message: expect.stringMatching(/^CLOUD_PROBE_DENY_CIDRS: /) as unknown });
      if (value.length > 3) expect(String(thrown)).not.toContain(value);
    },
  );

  it('parses resolvers with and without ports, without repeats', () => {
    expect(cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: '8.8.8.8, 9.9.9.9:5353, [2606:4700:4700::1111]:53, 2620:fe::fe' }).resolvers).toEqual([
      { address: '8.8.8.8', port: 53 },
      { address: '9.9.9.9', port: 5353 },
      { address: '2606:4700:4700::1111', port: 53 },
      { address: '2620:fe::fe', port: 53 },
    ]);
    expect(resolversFrom({ CLOUD_PROBE_RESOLVERS: '8.8.8.8,8.8.8.8:53' }, [])).toEqual([{ address: '8.8.8.8', port: 53 }]);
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
    '169.254.169.254',
    '8.8.8.8,8.8.4.4,1.1.1.1,1.0.0.1,9.9.9.9',
  ])('refuses the resolver list %s (internal, malformed, a name, too many)', (value) => {
    expect(() => cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: value })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
  });

  it('refuses a resolver inside the deny list, the default one too', () => {
    expect(() => cloudProbeSettings({ CLOUD_PROBE_RESOLVERS: '8.8.8.8', CLOUD_PROBE_DENY_CIDRS: '8.8.8.0/24' })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
    expect(() => cloudProbeSettings({ CLOUD_PROBE_DENY_CIDRS: '1.0.0.0/8' })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
  });

  it('the cloud policy of the deny list refuses Dozor own addresses and private ones, allows the rest', () => {
    const policy = createNetworkPolicy(cloudPolicySpec(denyCidrsFrom({ CLOUD_PROBE_DENY_CIDRS: '93.184.216.0/24' })));
    const allows = (text: string): boolean => {
      const ip = parseIp(text);
      if (ip === null) throw new Error(text);
      return NetworkPolicy.allowsAddress(policy, ip);
    };
    expect(allows('93.184.216.34')).toBe(false);
    expect(allows('10.0.0.1')).toBe(false);
    expect(allows('93.184.215.14')).toBe(true);
  });
});

describe('publicResolverTransport', () => {
  it('sends a query without a server to the first public resolver, never to the machine', async () => {
    const { transport, asked } = scripted([() => Promise.resolve(['93.184.216.34'])]);
    const dns = publicResolverTransport(servers, transport, () => 0);
    await expect(dns.query({ name: 'example.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['93.184.216.34']);
    expect(asked.map((q) => q.server)).toEqual([servers[0]]);
    expect(asked.every((q) => q.server !== null)).toBe(true);
  });

  it('a single resolver gets the whole time', async () => {
    const { transport, asked } = scripted([() => Promise.resolve(['1.2.3.4'])]);
    await publicResolverTransport([servers[0] ?? { address: '8.8.8.8', port: 53 }], transport, () => 0).query({ name: 'x.org', type: 'A', server: null, timeoutMs: 1000, signal: live() });
    expect(asked.map((q) => q.timeoutMs)).toEqual([1000]);
  });

  it('a silent resolver gets only its share, so the next one has the rest', async () => {
    let clock = 0;
    const { transport, asked } = scripted([
      () => {
        // the first one used its whole share and timed out
        clock += asked[0]?.timeoutMs ?? 0;
        return Promise.reject(err('ETIMEOUT'));
      },
      () => Promise.resolve(['1.2.3.4']),
    ]);
    const dns = publicResolverTransport(servers, transport, () => clock);
    await expect(dns.query({ name: 'x.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['1.2.3.4']);
    expect(asked.map((q) => [q.server, q.timeoutMs])).toEqual([
      [servers[0], 500],
      [servers[1], 500],
    ]);
  });

  it('a resolver that fails fast leaves the rest of its share to the next ones', async () => {
    let clock = 0;
    const four = [...servers, { address: '208.67.222.222', port: 53 }, { address: '208.67.220.220', port: 53 }];
    const { transport, asked } = scripted([
      () => {
        clock += 100;
        return Promise.reject(err('ESERVFAIL'));
      },
      () => {
        clock += 1;
        return Promise.reject(err('EREFUSED'));
      },
      () => {
        clock += 299;
        return Promise.reject(err('ETIMEOUT'));
      },
      () => Promise.resolve(['1.2.3.4']),
    ]);
    const dns = publicResolverTransport(four, transport, () => clock);
    await expect(dns.query({ name: 'x.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).resolves.toEqual(['1.2.3.4']);
    expect(asked.map((q) => q.timeoutMs)).toEqual([250, 300, 449, 600]);
  });

  it('asks every resolver even when the time is short, one millisecond at least', async () => {
    const { transport, asked } = scripted([() => Promise.reject(err('ETIMEOUT')), () => Promise.reject(err('ETIMEOUT'))]);
    await expect(publicResolverTransport(servers, transport, () => 0).query({ name: 'x.org', type: 'A', server: null, timeoutMs: 1, signal: live() })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    expect(asked.map((q) => q.timeoutMs)).toEqual([1, 1]);
  });

  it.each(['ENOTFOUND', 'ENODATA', 'ECANCELLED', 'EBADNAME'])('does not ask another resolver after %s', async (code) => {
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

  it('a failure after an abort of the run is final', async () => {
    const controller = new AbortController();
    const { transport, asked } = scripted([
      () => {
        controller.abort();
        return Promise.reject(err('ETIMEOUT'));
      },
    ]);
    await expect(publicResolverTransport(servers, transport, () => 0).query({ name: 'y.org', type: 'A', server: null, timeoutMs: 1000, signal: controller.signal })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    expect(asked).toHaveLength(1);
  });

  it('asks nobody with a NaN or spent time-out or an aborted run', async () => {
    const { transport, asked } = scripted([]);
    const dns = publicResolverTransport(servers, transport, () => 0);
    const aborted = new AbortController();
    aborted.abort();
    for (const [timeoutMs, signal] of [[Number.NaN, live()], [0, live()], [0.9, live()], [-5, live()], [1000, aborted.signal]] as const) {
      await expect(dns.query({ name: 'y.org', type: 'A', server: null, timeoutMs, signal })).rejects.toMatchObject({ code: 'ETIMEOUT' });
    }
    expect(asked).toEqual([]);
  });

  it('an error without a code tries the next resolver and is answered when all fail', async () => {
    const asked: DnsQuery[] = [];
    const transport: DnsTransport = {
      query: (query) => {
        asked.push(query);
        return Promise.reject(new TypeError('boom'));
      },
    };
    await expect(publicResolverTransport(servers, transport, () => 0).query({ name: 'y.org', type: 'A', server: null, timeoutMs: 1000, signal: live() })).rejects.toThrow('boom');
    expect(asked).toHaveLength(2);
  });

  it('passes a query that names its server (a DNS check resolver judged by the checker) unchanged', async () => {
    const { transport, asked } = scripted([() => Promise.resolve(['5.6.7.8'])]);
    const own = { address: '208.67.222.222', port: 53 };
    await publicResolverTransport(servers, transport, () => 0).query({ name: 'z.org', type: 'A', server: own, timeoutMs: 1000, signal: live() });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ server: own, timeoutMs: 1000 });
  });

  it('keeps its own copy of the list', async () => {
    const list = [{ address: '8.8.8.8', port: 53 }];
    const { transport, asked } = scripted([() => Promise.resolve(['1.2.3.4'])]);
    const dns = publicResolverTransport(list, transport, () => 0);
    list[0] = { address: '10.0.0.1', port: 53 };
    await dns.query({ name: 'z.org', type: 'A', server: null, timeoutMs: 1000, signal: live() });
    expect(asked[0]?.server).toEqual({ address: '8.8.8.8', port: 53 });
  });

  it('needs 1 to 4 resolvers', () => {
    expect(() => publicResolverTransport([])).toThrow(RangeError);
    expect(() => publicResolverTransport([...servers, ...servers, ...servers])).toThrow(RangeError);
  });
});
