// The look-up of the running API resolves through the public resolvers of the cloud and refuses Dozor's own addresses (T-355).
import type { Dialer, DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { expectedValue, TXT_PREFIX } from './challenge.ts';
import { ProbeDomainVerifier, productionProbeSettings } from './verifier.ts';

const CHALLENGE = 'A'.repeat(43);
const OWN = '93.184.216.0/24';

/** What the public resolvers are asked over: records every query, answers from `zone` by `TYPE name`. */
function direct(zone: Readonly<Record<string, readonly string[]>>): { transport: DnsTransport; asked: DnsQuery[] } {
  const asked: DnsQuery[] = [];
  return {
    asked,
    transport: {
      query: (query) => {
        asked.push(query);
        const answer = zone[`${query.type} ${query.name}`];
        return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
      },
    },
  };
}

function recordingDialer(): { dialer: Dialer; dialled: string[] } {
  const dialled: string[] = [];
  return {
    dialled,
    dialer: {
      dial: (target) => {
        dialled.push(target.address);
        return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    },
  };
}

describe('productionProbeSettings', () => {
  it('asks the TXT proof of the public resolvers, never the resolver of the machine', async () => {
    const net = direct({ [`TXT ${TXT_PREFIX}.example.com`]: [expectedValue(CHALLENGE)] });
    const settings = productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, { CLOUD_PROBE_RESOLVERS: '8.8.8.8, 9.9.9.9:5353' }, net.transport);
    const verifier = new ProbeDomainVerifier(settings);
    expect(await verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('verified');
    expect(net.asked).toHaveLength(1);
    expect(net.asked[0]?.server).toEqual({ address: '8.8.8.8', port: 53 });
  });

  it('the default resolvers when none are configured', async () => {
    const net = direct({});
    const verifier = new ProbeDomainVerifier(productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, {}, net.transport));
    expect(await verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('not_found');
    expect(net.asked.map((q) => q.server)).toEqual([{ address: '1.1.1.1', port: 53 }]);
  });

  it('adds Dozor own addresses to the deny list of the look-up, without repeats', () => {
    const settings = productionProbeSettings({ timeoutMs: 2_000, denyCidrs: ['198.51.100.0/24', OWN] }, { CLOUD_PROBE_DENY_CIDRS: OWN }, direct({}).transport);
    expect(settings.denyCidrs).toEqual(['198.51.100.0/24', OWN]);
    expect(settings.timeoutMs).toBe(2_000);
  });

  it('the file of a name that points at Dozor own addresses is never fetched; another public address is dialled', async () => {
    const env = { CLOUD_PROBE_DENY_CIDRS: OWN };
    const own = direct({ 'A own.example.com': ['93.184.216.10'] });
    const ownDialer = recordingDialer();
    const ownVerifier = new ProbeDomainVerifier({ ...productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, env, own.transport), dialer: ownDialer.dialer });
    expect(await ownVerifier.verify({ domain: 'own.example.com', method: 'file', challenge: CHALLENGE })).toBe('unreachable');
    expect(own.asked.length).toBeGreaterThan(0);
    expect(own.asked.every((q) => q.server !== null)).toBe(true);
    expect(ownDialer.dialled).toEqual([]);

    const other = direct({ 'A other.example.com': ['93.184.215.14'] });
    const otherDialer = recordingDialer();
    const otherVerifier = new ProbeDomainVerifier({ ...productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, env, other.transport), dialer: otherDialer.dialer });
    expect(await otherVerifier.verify({ domain: 'other.example.com', method: 'file', challenge: CHALLENGE })).toBe('unreachable');
    expect(otherDialer.dialled).toEqual(['93.184.215.14']);
  });

  it('does not start in production without the deny list, and names a malformed setting', () => {
    expect(() => productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, { NODE_ENV: 'production' })).toThrow(/CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(() => productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, { CLOUD_PROBE_RESOLVERS: '10.0.0.1' })).toThrow(/^CLOUD_PROBE_RESOLVERS: /);
    expect(productionProbeSettings({ timeoutMs: 2_000, denyCidrs: [] }, { NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: OWN }).denyCidrs).toEqual([OWN]);
  });
});
