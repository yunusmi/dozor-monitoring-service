import { describe, expect, it } from 'vitest';
import {
  AgentDiscoveryConsent,
  CreateAgentRequest,
  DEFAULT_ALLOW_CIDRS,
  DISCOVERY_PRIVATE_RANGES,
  DiscoveryNetworks,
  MAX_AGENT_ALLOW_NETWORKS,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  agentsCreate,
  discoveryAddresses,
  discoveryNetworksProblem,
  installAllowCidrs,
  isDiscoveryNetwork,
  isPrivateDiscoveryNetwork,
  networkWithin,
} from './index.ts';

const ENV = '01900000-0000-7000-8000-000000000001';
/** `count` distinct /30 networks (4 addresses each) inside 10.0.0.0/8. */
/** `count` distinct /32 networks inside 172.16.0.0/12, outside the default allow list. */
const outside32s = (count: number): string[] => Array.from({ length: count }, (_, i) => `172.16.${String(Math.floor(i / 256))}.${String(i % 256)}/32`);
const slash30s = (count: number): string[] => Array.from({ length: count }, (_, i) => `10.0.${String(Math.floor(i / 64))}.${String((i % 64) * 4)}/30`);

describe('discovery networks: the agent limits (T-412)', () => {
  it('are the limits of the agent: 100 networks, 4096 addresses', () => {
    expect(MAX_DISCOVERY_NETWORKS).toBe(100);
    expect(MAX_DISCOVERY_ADDRESSES).toBe(4096);
  });

  it('an IPv4 network in CIDR notation without host bits, nothing else', () => {
    for (const ok of ['10.0.4.0/24', '192.168.1.0/24', '10.0.0.5/32', '0.0.0.0/0', '255.255.255.255/32', '172.16.0.0/12']) expect(isDiscoveryNetwork(ok), ok).toBe(true);
    for (const bad of [
      '10.0.4.1/24', // host bits
      '10.0.4.0', // no prefix
      '10.0.4.0/33',
      '10.0.4.0/024',
      '010.0.4.0/24',
      '256.0.0.0/8',
      '10.0.4/24',
      'fd00::/8', // IPv6: the agent never walks one
      '::ffff:10.0.0.0/104',
      ' 10.0.4.0/24',
      '10.0.4.0/24 ',
      '10.0.4.0/24,10.0.5.0/24',
      "10.0.4.0/24'; rm -rf /",
      '$(id)',
      '10.0.4.0/24\n',
      '',
      '1'.repeat(19),
    ]) {
      expect(isDiscoveryNetwork(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('private ranges only (Q-131 interim): RFC 1918 and 100.64.0.0/10, the whole network inside, edges exact', () => {
    expect(DISCOVERY_PRIVATE_RANGES).toEqual(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']);
    for (const ok of ['10.0.0.0/8', '10.255.255.255/32', '172.16.0.0/12', '172.31.255.0/24', '192.168.0.0/16', '192.168.255.252/30', '100.64.0.0/10', '100.127.255.0/24']) {
      expect(isPrivateDiscoveryNetwork(ok), ok).toBe(true);
    }
    for (const bad of ['8.8.8.0/24', '11.0.0.0/24', '9.255.255.0/24', '172.15.255.0/24', '172.32.0.0/24', '192.169.0.0/24', '192.167.255.0/24', '100.63.255.0/24', '100.128.0.0/24', '10.0.0.0/7', '0.0.0.0/0', '172.16.0.0/11', '127.0.0.0/8', '169.254.0.0/16', 'bad', '10.0.0.1/24']) {
      expect(isPrivateDiscoveryNetwork(bad), bad).toBe(false);
    }
    expect(networkWithin('10.1.0.0/16', '10.0.0.0/8')).toBe(true);
    expect(networkWithin('10.0.0.0/8', '10.1.0.0/16')).toBe(false);
    expect(networkWithin('10.0.0.0/8', 'nope')).toBe(false);
  });

  it('counts addresses as the agent does: per network, an overlap twice, an invalid entry is endless', () => {
    expect(discoveryAddresses(['10.0.4.0/24'])).toBe(256);
    expect(discoveryAddresses(['10.0.4.0/24', '10.0.4.0/24'])).toBe(512);
    expect(discoveryAddresses(['10.0.0.0/20'])).toBe(4096);
    expect(discoveryAddresses(['10.0.4.0/24', 'bad'])).toBe(Number.POSITIVE_INFINITY);
    expect(discoveryAddresses([])).toBe(0);
  });

  it('the first problem of a list, in a fixed order', () => {
    expect(discoveryNetworksProblem(['10.0.4.0/24'])).toBeNull();
    expect(discoveryNetworksProblem(['10.0.0.0/20'])).toBeNull(); // exactly 4096
    expect(discoveryNetworksProblem(slash30s(100))).toBeNull(); // exactly 100 networks
    expect(discoveryNetworksProblem([])).toEqual({ kind: 'empty' });
    expect(discoveryNetworksProblem(slash30s(101))).toEqual({ kind: 'too_many' });
    expect(discoveryNetworksProblem(['10.0.4.0/24', 'x', '8.8.8.0/24'])).toEqual({ kind: 'invalid', items: ['x'] });
    expect(discoveryNetworksProblem(['10.0.4.0/24', '8.8.8.0/24'])).toEqual({ kind: 'not_private', items: ['8.8.8.0/24'] });
    expect(discoveryNetworksProblem(['10.0.0.0/19'])).toEqual({ kind: 'too_large', addresses: 8192 });
    expect(discoveryNetworksProblem(['10.0.0.0/20', '10.1.0.0/32'])).toEqual({ kind: 'too_large', addresses: 4097 });
  });

  it('the allow list of the commands: the defaults plus exactly the consented networks outside them, nothing wider', () => {
    expect(DEFAULT_ALLOW_CIDRS).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
    expect(installAllowCidrs(null)).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
    // everything inside the defaults: nothing is added
    expect(installAllowCidrs(['10.0.4.0/24', '192.168.1.0/28', '10.0.0.0/8'])).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
    expect(installAllowCidrs(['172.16.4.0/24', '10.0.4.0/24', '100.64.1.0/30', '172.16.4.0/24'])).toEqual(['10.0.0.0/8', '192.168.0.0/16', '172.16.4.0/24', '100.64.1.0/30']);
    for (const wide of ['172.16.0.0/12', '100.64.0.0/10']) expect(installAllowCidrs(['172.16.4.0/24', '100.64.1.0/30'])).not.toContain(wide);
  });

  it('refuses a list that would take the agent allow list past its 100 networks; exactly 100 is given', () => {
    expect(MAX_AGENT_ALLOW_NETWORKS).toBe(100);
    expect(installAllowCidrs(outside32s(98))).toHaveLength(100);
    expect(discoveryNetworksProblem(outside32s(98))).toBeNull();
    expect(discoveryNetworksProblem(outside32s(99))).toEqual({ kind: 'allow_too_many', outside: 99, max: 98 });
    // networks inside the defaults do not count
    expect(discoveryNetworksProblem([...outside32s(98), '10.0.4.0/30', '192.168.0.0/30'])).toBeNull();
    expect(DiscoveryNetworks.safeParse(outside32s(98)).success).toBe(true);
    const refused = DiscoveryNetworks.safeParse(outside32s(99));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.message).toContain('at most 98 networks outside 10.0.0.0/8, 192.168.0.0/16');
  });

  it('the schema says yes exactly when the list has no problem', () => {
    const lists: string[][] = [
      outside32s(98),
      outside32s(99),
      ['10.0.4.0/24'],
      ['10.0.0.0/20'],
      slash30s(100),
      [],
      slash30s(101),
      ['x'],
      ['8.8.8.0/24'],
      ['10.0.0.0/19'],
      ['10.0.0.0/20', '10.1.0.0/32'],
      ['10.0.4.1/24'],
      ['fd00::/8'],
      ['1'.repeat(100_000)],
    ];
    for (const cidrs of lists) expect(DiscoveryNetworks.safeParse(cidrs).success, cidrs.join(',').slice(0, 60)).toBe(discoveryNetworksProblem(cidrs) === null);
    expect(DiscoveryNetworks.safeParse('10.0.4.0/24').success).toBe(false);
    expect(DiscoveryNetworks.safeParse([4]).success).toBe(false);
    expect(DiscoveryNetworks.safeParse(null).success).toBe(false);
  });

  it('the consent is an object with the networks only', () => {
    expect(AgentDiscoveryConsent.safeParse({ cidrs: ['10.0.4.0/24'] }).success).toBe(true);
    expect(AgentDiscoveryConsent.safeParse({ cidrs: ['10.0.4.0/24'], ports: [22] }).success).toBe(false);
    expect(AgentDiscoveryConsent.safeParse({ cidrs: [] }).success).toBe(false);
    expect(AgentDiscoveryConsent.safeParse({}).success).toBe(false);
    expect(AgentDiscoveryConsent.safeParse(true).success).toBe(false);
  });
});

describe('POST /agents with the discovery consent (T-412)', () => {
  const base = { name: 'acme-dc-1', env_ids: [ENV] };
  it('takes no consent (discovery off) or a consent with valid networks; the body is the endpoint body', () => {
    expect(agentsCreate.body).toBe(CreateAgentRequest);
    expect(CreateAgentRequest.safeParse(base).success).toBe(true);
    expect(CreateAgentRequest.parse({ ...base, discovery: { cidrs: ['10.0.4.0/24'] } }).discovery).toEqual({ cidrs: ['10.0.4.0/24'] });
  });

  it('refuses a public, invalid, too large or empty list, a null and a bare flag, and names the field', () => {
    for (const discovery of [{ cidrs: ['8.8.8.0/24'] }, { cidrs: ['10.0.4.1/24'] }, { cidrs: ['10.0.0.0/16'] }, { cidrs: [] }, null, true, 'consent', { cidrs: '10.0.4.0/24' }]) {
      const parsed = CreateAgentRequest.safeParse({ ...base, discovery });
      expect(parsed.success, JSON.stringify(discovery)).toBe(false);
      expect(parsed.error?.issues[0]?.path[0]).toBe('discovery');
    }
  });
});
