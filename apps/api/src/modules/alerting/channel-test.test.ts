// A webhook test resolves the name through the public resolvers of the cloud and refuses Dozor's own addresses (T-355).
import type { Dialer, DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { ProductionChannelTester, TEST_ERRORS } from './channel-test.ts';

const OWN = '93.184.216.0/24';
const live = (): AbortSignal => new AbortController().signal;

function network(zone: Readonly<Record<string, readonly string[]>>): { direct: DnsTransport; dialer: Dialer; asked: DnsQuery[]; dialled: string[] } {
  const asked: DnsQuery[] = [];
  const dialled: string[] = [];
  return {
    asked,
    dialled,
    direct: {
      query: (query) => {
        asked.push(query);
        const answer = zone[`${query.type} ${query.name}`];
        return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
      },
    },
    dialer: {
      dial: (target) => {
        dialled.push(target.address);
        return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    },
  };
}

const webhook = (url: string) => ({ type: 'webhook' as const, url, secret: null });

describe('ProductionChannelTester network', () => {
  it('resolves the webhook host through the configured public resolvers, never the machine', async () => {
    const net = network({ 'A hooks.example.com': ['93.184.215.14'] });
    const tester = new ProductionChannelTester({ env: { CLOUD_PROBE_RESOLVERS: '9.9.9.9' }, direct: net.direct, dialer: net.dialer });
    expect(await tester.test(webhook('https://hooks.example.com/in'), live())).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
    expect(net.asked.length).toBeGreaterThan(0);
    expect(net.asked.every((q) => q.server?.address === '9.9.9.9' && q.server.port === 53)).toBe(true);
    expect(net.dialled).toEqual(['93.184.215.14']);
  });

  it('never dials Dozor own addresses (CLOUD_PROBE_DENY_CIDRS), by name or as a literal', async () => {
    const net = network({ 'A own.example.com': ['93.184.216.7'] });
    const tester = new ProductionChannelTester({ env: { CLOUD_PROBE_DENY_CIDRS: OWN }, direct: net.direct, dialer: net.dialer });
    const byName = await tester.test(webhook('https://own.example.com/in'), live());
    expect(byName.ok).toBe(false);
    expect(net.dialled).toEqual([]);
    expect(net.asked.every((q) => q.server !== null)).toBe(true);
    expect(await tester.test(webhook('https://93.184.216.7/in'), live())).toMatchObject({ ok: false });
    expect(net.dialled).toEqual([]);
    // without the deny list the same name is dialled: the refusal above is the deny list's
    const open = network({ 'A own.example.com': ['93.184.216.7'] });
    await new ProductionChannelTester({ env: {}, direct: open.direct, dialer: open.dialer }).test(webhook('https://own.example.com/in'), live());
    expect(open.dialled).toEqual(['93.184.216.7']);
  });

  it('does not start in production without the deny list', () => {
    expect(() => new ProductionChannelTester({ env: { NODE_ENV: 'production' } })).toThrow(/CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(() => new ProductionChannelTester({ env: { NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: OWN } })).not.toThrow();
  });
});
