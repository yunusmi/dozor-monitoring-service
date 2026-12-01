import { describe, expect, it } from 'vitest';
import { classifyIp, cidrContains, parseCidr, parseIp } from './ip.ts';
import { type NetworkPolicySpec, createNetworkPolicy } from './policy.ts';
import { PUBLIC } from './testing/fakes.ts';

const ip = (text: string) => {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`not an address: ${text}`);
  return parsed;
};

describe('parseIp', () => {
  it('reads the value of every textual form', () => {
    expect(ip('1.2.3.4').value).toBe(0x01020304n);
    expect(ip('::').value).toBe(0n);
    expect(ip('::1').value).toBe(1n);
    expect(ip('1::').value).toBe(1n << 112n);
    expect(ip('2001:DB8::8:800:200C:417A').value).toBe(0x20010db80000000000080800200c417an);
    expect(ip('1:2:3:4:5:6:7:8').value).toBe(0x00010002000300040005000600070008n);
    expect(ip('::ffff:1.2.3.4').value).toBe(0xffff01020304n);
    expect(ip('64:ff9b::10.0.0.1').value).toBe((0x64ff9bn << 96n) | 0x0a000001n);
  });

  it.each([
    '', '1.2.3', '1.2.3.4.5', '01.2.3.4', '0x7f.0.0.1', '2130706433', '256.1.1.1', ' 1.2.3.4', '1.2.3.4 ', '1.2.3.4/32',
    'fe80::1%eth0', 'fe80::1%25', '[::1]', '::1::', ':::', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', 'g::1', '::12345', 'localhost',
  ])('refuses %j', (text) => {
    expect(parseIp(text)).toBeNull();
  });
});

describe('parseCidr', () => {
  it('matches exactly the addresses of the block', () => {
    const cidr = parseCidr('84.201.0.0/16');
    if (cidr === null) throw new Error('cidr');
    expect(cidrContains(cidr, ip('84.201.0.0'))).toBe(true);
    expect(cidrContains(cidr, ip('84.201.255.255'))).toBe(true);
    expect(cidrContains(cidr, ip('84.200.255.255'))).toBe(false);
    expect(cidrContains(cidr, ip('84.202.0.0'))).toBe(false);
    expect(cidrContains(cidr, ip('::ffff:84.201.0.1'))).toBe(false);
  });

  it('accepts the extreme prefixes', () => {
    const all = parseCidr('0.0.0.0/0');
    const one = parseCidr('::1/128');
    expect(all !== null && cidrContains(all, ip('255.255.255.255'))).toBe(true);
    expect(one !== null && cidrContains(one, ip('::1')) && !cidrContains(one, ip('::2'))).toBe(true);
  });

  it.each(['10.0.0.0', '10.0.0.0/', '10.0.0.0/33', '10.0.0.0/08', '10.0.0.0/-1', '10.0.0.5/8', '::/129', '::1/64', '10.0.0.0/8/8', 'x/8', ''])(
    'refuses %j',
    (text) => {
      expect(parseCidr(text)).toBeNull();
    },
  );
});

// first and last address of every blocked range, and the neighbours that are public
const BLOCKED: readonly (readonly [string, string])[] = [
  ['0.0.0.0', 'unspecified'], ['0.255.255.255', 'unspecified'], ['::', 'unspecified'],
  ['127.0.0.0', 'loopback'], ['127.0.0.1', 'loopback'], ['127.255.255.255', 'loopback'], ['::1', 'loopback'],
  ['10.0.0.0', 'private'], ['10.255.255.255', 'private'], ['172.16.0.0', 'private'], ['172.31.255.255', 'private'],
  ['192.168.0.0', 'private'], ['192.168.255.255', 'private'], ['fc00::', 'private'], ['fdff:ffff::1', 'private'], ['fec0::1', 'private'],
  ['169.254.0.0', 'link_local'], ['169.254.255.255', 'link_local'], ['fe80::1', 'link_local'], ['febf:ffff::1', 'link_local'],
  ['100.64.0.0', 'shared'], ['100.127.255.255', 'shared'],
  ['169.254.169.254', 'metadata'], ['169.254.170.2', 'metadata'], ['168.63.129.16', 'metadata'], ['100.100.100.200', 'metadata'],
  ['192.0.0.192', 'metadata'], ['fd00:ec2::254', 'metadata'], ['fd20:ce::254', 'metadata'],
  ['224.0.0.0', 'multicast'], ['239.255.255.255', 'multicast'], ['ff02::1', 'multicast'],
  ['192.0.0.1', 'reserved'], ['192.0.2.1', 'reserved'], ['198.18.0.0', 'reserved'], ['198.19.255.255', 'reserved'],
  ['198.51.100.7', 'reserved'], ['203.0.113.7', 'reserved'], ['240.0.0.0', 'reserved'], ['255.255.255.255', 'reserved'],
  ['2001:db8::1', 'reserved'], ['2001:2::1', 'reserved'], ['2001:20::1', 'reserved'], ['3fff::1', 'reserved'],
  ['100::1', 'reserved'], ['1fff:ffff::1', 'reserved'], ['4000::1', 'reserved'], ['5f00::1', 'reserved'],
  ['::ffff:8.8.8.8', 'embedded_ipv4'], ['::ffff:127.0.0.1', 'embedded_ipv4'], ['::ffff:a9fe:a9fe', 'embedded_ipv4'],
  ['::ffff:0:10.0.0.1', 'embedded_ipv4'], ['::127.0.0.1', 'embedded_ipv4'], ['::8.8.8.8', 'embedded_ipv4'],
  ['64:ff9b::7f00:1', 'embedded_ipv4'], ['64:ff9b:1::1', 'embedded_ipv4'], ['2002:7f00:1::1', 'embedded_ipv4'],
  ['2001::1', 'embedded_ipv4'], ['2001:0:ffff::1', 'embedded_ipv4'], ['192.88.99.1', 'embedded_ipv4'],
  ['2a00:1450::5efe:10.0.0.1', 'embedded_ipv4'], ['2a00:1450::200:5efe:7f00:1', 'embedded_ipv4'],
];

const OPEN = [
  '1.0.0.0', '1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0',
  '168.63.129.15', '168.63.129.17', '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.0', '192.0.3.0',
  '192.88.98.255', '192.88.100.0', '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0',
  '203.0.112.255', '203.0.114.0', '223.255.255.255',
  '2000::1', '2001:200::1', '2001:4860:4860::8888', '2001:db7:ffff::1', '2001:db9::1', '2003::1', '2606:4700:4700::1111', '3ffe:ffff::1', '3fff:1000::1',
];

describe('public_only', () => {
  const policy = createNetworkPolicy(PUBLIC);

  it.each(BLOCKED)('%s is %s and refused', (text, kind) => {
    expect(classifyIp(ip(text))).toBe(kind);
    expect(policy.allowsAddress(ip(text))).toBe(false);
  });

  it.each(OPEN)('%s is public', (text) => {
    expect(classifyIp(ip(text))).toBe('public');
    expect(policy.allowsAddress(ip(text))).toBe(true);
  });

  it('the deny list wins over public', () => {
    const own = createNetworkPolicy({ ...PUBLIC, denyCidrs: ['8.8.8.0/24', '2a00::/16'] });
    expect(own.allowsAddress(ip('8.8.8.8'))).toBe(false);
    expect(own.allowsAddress(ip('2a00::1'))).toBe(false);
    expect(own.allowsAddress(ip('8.8.9.8'))).toBe(true);
  });
});

describe('allow_list', () => {
  const policy = (cidrs: readonly string[], denyCidrs: readonly string[] = []) =>
    createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs }, denyCidrs, ports: 'any' });

  it('allows the listed networks and nothing else, public addresses included', () => {
    const agent = policy(['10.1.0.0/16']);
    expect(agent.allowsAddress(ip('10.1.255.255'))).toBe(true);
    expect(agent.allowsAddress(ip('10.2.0.0'))).toBe(false);
    expect(agent.allowsAddress(ip('8.8.8.8'))).toBe(false);
    expect(agent.allowsAddress(ip('127.0.0.1'))).toBe(false);
    expect(policy([]).allowsAddress(ip('8.8.8.8'))).toBe(false);
  });

  it('deny wins', () => {
    expect(policy(['10.0.0.0/8'], ['10.1.0.0/16']).allowsAddress(ip('10.1.2.3'))).toBe(false);
  });

  it('metadata needs an exact host route', () => {
    for (const wide of ['0.0.0.0/0', '169.254.0.0/16', '169.254.169.254/31']) {
      expect(policy([wide]).allowsAddress(ip('169.254.169.254'))).toBe(false);
    }
    expect(policy(['169.254.0.0/16']).allowsAddress(ip('169.254.1.1'))).toBe(true);
    expect(policy(['169.254.169.254/32']).allowsAddress(ip('169.254.169.254'))).toBe(true);
    expect(policy(['::/0']).allowsAddress(ip('fd00:ec2::254'))).toBe(false);
    expect(policy(['fd00:ec2::254/128']).allowsAddress(ip('fd00:ec2::254'))).toBe(true);
  });

  it.each(['0.0.0.0', '224.0.0.1', '255.255.255.255', '::', 'ff02::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::1', '2001::1', '2a00::5efe:a00:1'])(
    'never %s, even with everything allowed',
    (text) => {
      expect(policy(['0.0.0.0/0', '::/0', '255.255.255.255/32']).allowsAddress(ip(text))).toBe(false);
    },
  );
});

describe('ports', () => {
  it('single ports and inclusive ranges', () => {
    const policy = createNetworkPolicy({ ...PUBLIC, ports: [80, [8000, 8010]] });
    expect([79, 80, 81, 7999, 8000, 8010, 8011].map((port) => policy.allowsPort(port))).toEqual([false, true, false, false, true, true, false]);
  });

  it('an empty list allows nothing; "any" allows every real port and no nonsense', () => {
    expect(createNetworkPolicy({ ...PUBLIC, ports: [] }).allowsPort(443)).toBe(false);
    const any = createNetworkPolicy(PUBLIC);
    expect([1, 65535].every((port) => any.allowsPort(port))).toBe(true);
    expect([0, 65536, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].some((port) => any.allowsPort(port))).toBe(false);
  });
});

describe('a malformed policy is never built', () => {
  it.each<readonly [string, unknown]>([
    ['no addresses', { denyCidrs: [], ports: 'any' }],
    ['unknown kind', { ...PUBLIC, addresses: { kind: 'all' } }],
    ['no deny list', { addresses: PUBLIC.addresses, ports: 'any' }],
    ['bad deny', { ...PUBLIC, denyCidrs: ['10.0.0.1/8'] }],
    ['bad allow', { ...PUBLIC, addresses: { kind: 'allow_list', cidrs: ['10.0.0.0'] } }],
    ['no allow list', { ...PUBLIC, addresses: { kind: 'allow_list' } }],
    ['no ports', { addresses: PUBLIC.addresses, denyCidrs: [] }],
    ['port zero', { ...PUBLIC, ports: [0] }],
    ['port NaN', { ...PUBLIC, ports: [Number.NaN] }],
    ['turned range', { ...PUBLIC, ports: [[90, 80]] }],
    ['half a range', { ...PUBLIC, ports: [[90]] }],
  ])('%s', (_name, spec) => {
    expect(() => createNetworkPolicy(spec as NetworkPolicySpec)).toThrow();
  });
});
