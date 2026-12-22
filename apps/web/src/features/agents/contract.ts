// The adapter of T3 to @dozor/contracts for the networks discovery may scan (the boundary of the package, T-114; source.ts still
// imports the package directly and is on the list to migrate). The rule is the contract's own (agents/discovery-networks.ts, T-412):
// the agent applies it at start, POST /agents and the onboarding form O4 apply it too (T-414).
import {
  DISCOVERY_PRIVATE_RANGES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  discoveryNetworksProblem,
  networkWithin,
  type DiscoveryNetworksProblem,
} from '@dozor/contracts/agents';

export { DISCOVERY_PRIVATE_RANGES, MAX_DISCOVERY_ADDRESSES, MAX_DISCOVERY_NETWORKS, type DiscoveryNetworksProblem };

export interface DiscoveryParse {
  readonly cidrs: readonly string[];
  /** null: the networks may go to POST /agents and into DOZOR_DISCOVERY_CIDRS; otherwise the first reason of the contract. */
  readonly problem: DiscoveryNetworksProblem | null;
}

/** The networks typed in the field: split on commas, spaces and new lines; a repeat is dropped, the order kept (as O4); then the rule. */
export function parseDiscoveryCidrs(raw: string): DiscoveryParse {
  const cidrs = [...new Set(raw.split(/[\s,]+/).filter((s) => s !== ''))];
  return { cidrs, problem: discoveryNetworksProblem(cidrs) };
}

/**
 * Why the T3 form refuses the discovery networks, the first reason in this order: the reasons of the contract (as O4 and the agent),
 * then a network that no typed allowed network contains. `allow_too_many` of the contract is left out: it limits the allow list the
 * commands of POST /agents build (the defaults plus the consented networks); T3 puts the typed allowed networks into DOZOR_ALLOW_CIDRS
 * and never widens them, and the allowed field has its own limit (MAX_CIDRS of install.ts).
 */
export type FormDiscoveryProblem =
  | Exclude<DiscoveryNetworksProblem, { readonly kind: 'allow_too_many' }>
  /** The agent scans only the addresses its allow list permits (apps/agent discovery.ts): these would be consented and never scanned. */
  | { readonly kind: 'not_allowed'; readonly items: readonly string[] };

/**
 * null: the networks may go to POST /agents and into the commands. `allowCidrs`: the valid typed allowed networks; a discovery network
 * must lie entirely inside ONE of them (networkWithin of the contract), a network covered only by several together is refused too.
 */
export function formDiscoveryProblem(parsed: DiscoveryParse, allowCidrs: readonly string[]): FormDiscoveryProblem | null {
  if (parsed.problem !== null && parsed.problem.kind !== 'allow_too_many') return parsed.problem;
  const outside = parsed.cidrs.filter((cidr) => !allowCidrs.some((allowed) => networkWithin(cidr, allowed)));
  return outside.length > 0 ? { kind: 'not_allowed', items: outside } : null;
}
