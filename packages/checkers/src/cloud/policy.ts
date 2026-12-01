import { type Cidr, type IpAddress, cidrContains, classifyIp, parseCidr } from './ip.ts';

export type PortRule = number | readonly [from: number, to: number];

// What a probe may connect to. There is no default policy: the caller states every part of it.
export interface NetworkPolicySpec {
  // public_only: the cloud. allow_list: the agent, exactly the networks the customer listed (public ones too).
  readonly addresses: { readonly kind: 'public_only' } | { readonly kind: 'allow_list'; readonly cidrs: readonly string[] };
  // Refused in any case, e.g. the public addresses of Dozor itself or a network-specific NAT64 prefix.
  readonly denyCidrs: readonly string[];
  readonly ports: 'any' | readonly PortRule[];
}

// Never reachable, whatever the allow list says: there is no single host behind them, or the real one is hidden.
const NEVER: ReadonlySet<string> = new Set(['unspecified', 'multicast', 'embedded_ipv4']);
const BROADCAST = 0xffffffffn;

function parseAll(list: readonly string[], name: string): readonly Cidr[] {
  if (!Array.isArray(list)) throw new RangeError(`${name} must be a list of CIDRs`);
  return list.map((text: string) => {
    const cidr = parseCidr(text);
    if (cidr === null) throw new RangeError(`${name}: invalid CIDR`);
    return cidr;
  });
}

export const isPort = (port: unknown): port is number =>
  typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;

function parsePorts(ports: NetworkPolicySpec['ports']): readonly (readonly [number, number])[] {
  if (ports === 'any') return [[1, 65535]];
  if (!Array.isArray(ports)) throw new RangeError('ports must be "any" or a list');
  return ports.map((rule: PortRule) => {
    const [from, to] = Array.isArray(rule) ? (rule as readonly [number, number]) : ([rule, rule] as const);
    if (!isPort(from) || !isPort(to) || from > to) throw new RangeError('ports: invalid port rule');
    return [from, to] as const;
  });
}

// A class with private state: an object that only looks like a policy cannot be passed in its place.
export class NetworkPolicy {
  readonly #allow: readonly Cidr[] | null;
  readonly #deny: readonly Cidr[];
  readonly #ports: readonly (readonly [number, number])[];

  constructor(spec: NetworkPolicySpec) {
    const { addresses } = spec;
    if (addresses.kind === 'public_only') this.#allow = null;
    else if (addresses.kind === 'allow_list') this.#allow = parseAll(addresses.cidrs, 'addresses.cidrs');
    else throw new RangeError('addresses: unknown kind');
    this.#deny = parseAll(spec.denyCidrs, 'denyCidrs');
    this.#ports = parsePorts(spec.ports);
  }

  allowsAddress(ip: IpAddress): boolean {
    const kind = classifyIp(ip);
    if (NEVER.has(kind) || (ip.family === 4 && ip.value === BROADCAST)) return false;
    if (this.#deny.some((cidr) => cidrContains(cidr, ip))) return false;
    if (this.#allow === null) return kind === 'public';
    // a wide network must not open the cloud credentials by accident: metadata only as an exact host route
    const hostRoute = ip.family === 4 ? 32 : 128;
    return this.#allow.some((cidr) => cidrContains(cidr, ip) && (kind !== 'metadata' || cidr.prefix === hostRoute));
  }

  allowsPort(port: number): boolean {
    return isPort(port) && this.#ports.some(([from, to]) => port >= from && port <= to);
  }
}

export function createNetworkPolicy(spec: NetworkPolicySpec): NetworkPolicy {
  return new NetworkPolicy(spec);
}
