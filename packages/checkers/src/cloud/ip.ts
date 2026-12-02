import { isIPv4, isIPv6 } from 'node:net';

export interface IpAddress {
  readonly family: 4 | 6;
  readonly value: bigint;
  readonly text: string;
}

// Strict textual forms only: dotted decimal IPv4 without leading zeros, RFC 4291 IPv6 without a zone id and brackets.
export function parseIp(text: string): IpAddress | null {
  if (typeof text !== 'string' || text.length > 45 || text.includes('%')) return null;
  if (isIPv4(text)) return { family: 4, value: ipv4Value(text), text };
  if (!isIPv6(text)) return null;
  const value = ipv6Value(text.toLowerCase());
  return value === null ? null : { family: 6, value, text: text.toLowerCase() };
}

function ipv4Value(text: string): bigint {
  return text.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n);
}

function ipv6Value(text: string): bigint | null {
  let source = text;
  const lastColon = source.lastIndexOf(':');
  const tail = source.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4Value(tail);
    source = `${source.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const groupsOf = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const halves = source.split('::');
  const head = groupsOf(halves[0] ?? '');
  const rest = halves.length === 2 ? groupsOf(halves[1] ?? '') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...rest];
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(`0x${group}`), 0n);
}

export interface Cidr {
  readonly family: 4 | 6;
  readonly value: bigint;
  readonly prefix: number;
}

const bitsOf = (family: 4 | 6): number => (family === 4 ? 32 : 128);

// Strict: an explicit prefix and no host bits ("10.0.0.5/8" is ambiguous and refused).
export function parseCidr(text: string): Cidr | null {
  const match = typeof text === 'string' && text.length <= 49 ? /^([^/]+)\/(0|[1-9]\d{0,2})$/.exec(text) : null;
  if (match === null) return null;
  const ip = parseIp(match[1] ?? '');
  const prefix = Number(match[2]);
  if (ip === null || prefix > bitsOf(ip.family)) return null;
  const hostBits = BigInt(bitsOf(ip.family) - prefix);
  if ((ip.value >> hostBits) << hostBits !== ip.value) return null;
  return { family: ip.family, value: ip.value, prefix };
}

export function cidrContains(cidr: Cidr, ip: IpAddress): boolean {
  if (cidr.family !== ip.family) return false;
  const shift = BigInt(bitsOf(cidr.family) - cidr.prefix);
  return cidr.value >> shift === ip.value >> shift;
}

export type IpClass =
  | 'public'
  | 'unspecified'
  | 'loopback'
  | 'private'
  | 'link_local'
  | 'shared' // carrier grade NAT
  | 'metadata'
  | 'multicast'
  | 'reserved'
  | 'embedded_ipv4'; // mapped, translated, 6to4, Teredo, ISATAP: the real destination is another address

function cidrs(...list: string[]): readonly Cidr[] {
  return list.map((text) => {
    const cidr = parseCidr(text);
    if (cidr === null) throw new RangeError(`bad CIDR in the address table: ${text}`);
    return cidr;
  });
}

// The order matters: the first match wins. Metadata comes first because it lies inside wider blocks,
// and 168.63.129.16 (Azure) even looks like an ordinary public address.
const TABLE: readonly (readonly [IpClass, readonly Cidr[]])[] = [
  [
    'metadata',
    cidrs(
      '169.254.169.254/32', // AWS, GCP, Azure, Yandex Cloud, OpenStack, DigitalOcean, Hetzner
      '169.254.169.253/32', // AWS DNS
      '169.254.169.123/32', // AWS time service
      '169.254.170.2/32', // AWS ECS credentials
      '169.254.170.23/32', // AWS EKS pod identity
      '168.63.129.16/32', // Azure wire server
      '100.100.100.200/32', // Alibaba Cloud
      '192.0.0.192/32', // Oracle Cloud
      '169.254.0.23/32', // Tencent Cloud
      '169.254.10.10/32',
      '169.254.42.42/32', // Scaleway
      '169.254.0.55/32', // Tencent Cloud, credentials
      '100.96.0.96/32', // Volcano Engine
      'fe80::a9fe:a9fe/128', // OpenStack and Hetzner over IPv6
      'fd00:c1::a9fe:a9fe/128', // Oracle Cloud
      'fd00:a9fe:a9fe::1/128', // Akamai (Linode)
      'fd00:42::42/128', // Scaleway
      'fd00:ec2::254/128',
      'fd00:ec2::253/128',
      'fd00:ec2::123/128',
      'fd00:ec2::23/128',
      'fd20:ce::254/128', // GCP
    ),
  ],
  ['unspecified', cidrs('0.0.0.0/8', '::/128')],
  ['loopback', cidrs('127.0.0.0/8', '::1/128')],
  ['private', cidrs('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7', 'fec0::/10')],
  ['link_local', cidrs('169.254.0.0/16', 'fe80::/10')],
  ['shared', cidrs('100.64.0.0/10')],
  ['multicast', cidrs('224.0.0.0/4', 'ff00::/8')],
  [
    'embedded_ipv4',
    cidrs(
      '::/96', // IPv4-compatible
      '::ffff:0:0/96', // IPv4-mapped
      '::ffff:0:0:0/96', // IPv4-translated (SIIT)
      '64:ff9b::/96', // NAT64
      '64:ff9b:1::/48', // local-use NAT64
      '2001::/32', // Teredo
      '2002::/16', // 6to4
      '192.88.99.0/24', // 6to4 relay anycast
    ),
  ],
  [
    'reserved',
    cidrs(
      '192.0.0.0/24', '192.0.2.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4',
      '2001::/23', '2001:db8::/32', '3fff::/20',
    ),
  ],
];

const GLOBAL_UNICAST_V6 = cidrs('2000::/3');

export function classifyIp(ip: IpAddress): IpClass {
  for (const [kind, list] of TABLE) {
    if (list.some((cidr) => cidrContains(cidr, ip))) return kind;
  }
  if (ip.family === 4) return 'public';
  // ISATAP: the interface id is [00|02]00:5efe:a.b.c.d under any prefix
  const marker = (ip.value >> 32n) & 0xffffffffn;
  if (marker === 0x00005efen || marker === 0x02005efen) return 'embedded_ipv4';
  // everything outside 2000::/3 is unassigned or special
  return GLOBAL_UNICAST_V6.some((cidr) => cidrContains(cidr, ip)) ? 'public' : 'reserved';
}
