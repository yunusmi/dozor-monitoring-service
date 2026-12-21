// The networks an agent may scan for services (discovery, onboarding O4 and T3), one rule for every side: the request of
// `POST /agents`, the install command the API builds, the forms. The limits are the agent's own (apps/agent settings.ts,
// DOZOR_DISCOVERY_CIDRS): IPv4 networks in CIDR notation without host bits, at most 100 of them, at most 4096 addresses
// together; and the allow list the commands give it (the defaults plus the consented networks outside them) holds at most 100.
// An agent given anything else refuses to start, so a command with such a list is never handed out.
//
// OPEN (Q-131): whether a public range may be scanned at all. Interim: private ranges only (DISCOVERY_PRIVATE_RANGES), so a
// typo cannot point the scan of a customer's agent at somebody else's servers on the internet.
import { z } from 'zod';
import { isCidr } from '../common/index.ts';

/** At most this many networks (the agent refuses more). */
export const MAX_DISCOVERY_NETWORKS = 100;
/** At most this many IPv4 addresses in all the networks together (the agent's MAX_DISCOVERY_HOSTS). */
export const MAX_DISCOVERY_ADDRESSES = 4096;
/** The longest IPv4 CIDR text: `255.255.255.255/32`. */
export const MAX_DISCOVERY_NETWORK_TEXT = 18;
/** Interim answer of Q-131: discovery only inside these ranges (RFC 1918 and the shared address space of RFC 6598). */
export const DISCOVERY_PRIVATE_RANGES: readonly string[] = Object.freeze(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']);
/** The networks the checks of an agent installed by the commands of `POST /agents` may reach, before discovery (infra/agent/README.md). */
export const DEFAULT_ALLOW_CIDRS: readonly string[] = Object.freeze(['10.0.0.0/8', '192.168.0.0/16']);
/** At most this many networks in DOZOR_ALLOW_CIDRS (the agent's MAX_CIDRS in apps/agent settings.ts refuses more). */
export const MAX_AGENT_ALLOW_NETWORKS = 100;

interface V4Network {
  readonly base: number;
  readonly prefix: number;
}

/** A valid IPv4 CIDR as numbers, or null. */
function v4(text: string): V4Network | null {
  if (typeof text !== 'string' || text.length > MAX_DISCOVERY_NETWORK_TEXT || !isCidr(text, 4)) return null;
  const [address = '', prefix = ''] = text.split('/');
  return { base: address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0), prefix: Number(prefix) };
}

const block = (prefix: number): number => 2 ** (32 - prefix);

/** Is `inner` a valid IPv4 network that lies entirely inside the valid IPv4 network `outer`. */
export function networkWithin(inner: string, outer: string): boolean {
  const a = v4(inner);
  const b = v4(outer);
  return a !== null && b !== null && a.prefix >= b.prefix && Math.floor(a.base / block(b.prefix)) === Math.floor(b.base / block(b.prefix));
}

/** One network discovery may be given: IPv4, CIDR notation, no host bits (`10.0.4.0/24` yes, `10.0.4.1/24` and `fd00::/8` no). */
export const isDiscoveryNetwork = (text: string): boolean => v4(text) !== null;

/** Inside one of DISCOVERY_PRIVATE_RANGES (false for anything that is not a discovery network). */
export const isPrivateDiscoveryNetwork = (text: string): boolean => DISCOVERY_PRIVATE_RANGES.some((range) => networkWithin(text, range));

/** IPv4 addresses in the networks together, as the agent counts them (an overlap counts twice); Infinity for an invalid entry. */
export function discoveryAddresses(cidrs: readonly string[]): number {
  let total = 0;
  for (const text of cidrs) {
    const net = v4(text);
    if (net === null) return Number.POSITIVE_INFINITY;
    total += block(net.prefix);
  }
  return total;
}

/**
 * DOZOR_ALLOW_CIDRS of the install commands: the defaults, then exactly the discovery networks no default contains (in their order,
 * a repeat once). The agent scans only what its allow list also allows, and a found service becomes a check through this agent, so
 * a consented network outside the defaults must be in it; nothing wider than the consent is added.
 */
export function installAllowCidrs(discovery: readonly string[] | null): readonly string[] {
  const out = [...DEFAULT_ALLOW_CIDRS];
  for (const cidr of discovery ?? []) {
    if (!out.includes(cidr) && !DEFAULT_ALLOW_CIDRS.some((range) => networkWithin(cidr, range))) out.push(cidr);
  }
  return out;
}

/** Why a list of networks may not be given to discovery; the first reason found, in this order. */
export type DiscoveryNetworksProblem =
  | { readonly kind: 'empty' }
  | { readonly kind: 'too_many' }
  | { readonly kind: 'invalid'; readonly items: readonly string[] }
  | { readonly kind: 'not_private'; readonly items: readonly string[] }
  | { readonly kind: 'too_large'; readonly addresses: number }
  /** The networks outside DEFAULT_ALLOW_CIDRS would take the allow list of the agent past MAX_AGENT_ALLOW_NETWORKS. */
  | { readonly kind: 'allow_too_many'; readonly outside: number; readonly max: number };

/** null: the list may be given to discovery. The entries are taken as they are (no trimming). */
export function discoveryNetworksProblem(cidrs: readonly string[]): DiscoveryNetworksProblem | null {
  if (cidrs.length === 0) return { kind: 'empty' };
  if (cidrs.length > MAX_DISCOVERY_NETWORKS) return { kind: 'too_many' };
  const invalid = cidrs.filter((c) => !isDiscoveryNetwork(c));
  if (invalid.length > 0) return { kind: 'invalid', items: invalid };
  const outside = cidrs.filter((c) => !isPrivateDiscoveryNetwork(c));
  if (outside.length > 0) return { kind: 'not_private', items: outside };
  const addresses = discoveryAddresses(cidrs);
  if (addresses > MAX_DISCOVERY_ADDRESSES) return { kind: 'too_large', addresses };
  const allow = installAllowCidrs(cidrs).length;
  const room = MAX_AGENT_ALLOW_NETWORKS - DEFAULT_ALLOW_CIDRS.length;
  return allow > MAX_AGENT_ALLOW_NETWORKS ? { kind: 'allow_too_many', outside: allow - DEFAULT_ALLOW_CIDRS.length, max: room } : null;
}

/** The list as the API takes it. */
export const DiscoveryNetworks = z
  .array(
    z
      .string()
      .max(MAX_DISCOVERY_NETWORK_TEXT)
      .check(z.refine(isDiscoveryNetwork, { message: 'an IPv4 network in CIDR notation without host bits (10.0.4.0/24)' }))
      .check(z.refine(isPrivateDiscoveryNetwork, { message: `a private network (${DISCOVERY_PRIVATE_RANGES.join(', ')})` })),
  )
  .min(1)
  .max(MAX_DISCOVERY_NETWORKS)
  .check(z.refine((cidrs) => discoveryAddresses(cidrs) <= MAX_DISCOVERY_ADDRESSES, { message: `at most ${MAX_DISCOVERY_ADDRESSES} addresses together` }))
  .check(
    z.refine((cidrs) => installAllowCidrs(cidrs).length <= MAX_AGENT_ALLOW_NETWORKS, {
      message: `at most ${MAX_AGENT_ALLOW_NETWORKS - DEFAULT_ALLOW_CIDRS.length} networks outside ${DEFAULT_ALLOW_CIDRS.join(', ')} (the allow list of the agent takes ${MAX_AGENT_ALLOW_NETWORKS})`,
    }),
  );

/**
 * The consent to discovery given when the agent is registered: present means the person allowed it for these networks only, absent
 * means no discovery. It shapes the install commands of the answer; it is not stored.
 */
export const AgentDiscoveryConsent = z.strictObject({ cidrs: DiscoveryNetworks });
