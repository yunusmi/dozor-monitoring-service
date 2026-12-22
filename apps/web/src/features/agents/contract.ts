// The adapter of T3 to @dozor/contracts for the networks discovery may scan (the boundary of the package, T-114; source.ts still
// imports the package directly and is on the list to migrate). The rule is the contract's own (agents/discovery-networks.ts, T-412):
// the agent applies it at start, POST /agents and the onboarding form O4 apply it too (T-414).
import {
  DEFAULT_ALLOW_CIDRS,
  DISCOVERY_PRIVATE_RANGES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  discoveryNetworksProblem,
  networkWithin,
  type DiscoveryNetworksProblem,
} from '@dozor/contracts/agents';

export { DEFAULT_ALLOW_CIDRS, DISCOVERY_PRIVATE_RANGES, MAX_DISCOVERY_ADDRESSES, MAX_DISCOVERY_NETWORKS, type DiscoveryNetworksProblem };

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
 * Why the T3 form refuses the discovery networks, the first reason in this order: every reason of the contract (as O4, the agent and
 * POST /agents, which refuses a list breaking any of them, allow_too_many included: T3 sends the consent there), then a network that
 * no typed allowed network contains.
 */
export type FormDiscoveryProblem =
  | DiscoveryNetworksProblem
  /** The agent scans only the addresses its allow list permits (apps/agent discovery.ts): these would be consented and never scanned. */
  | { readonly kind: 'not_allowed'; readonly items: readonly string[] };

/**
 * null: the networks may go to POST /agents and into the commands. `allowCidrs`: the valid typed allowed networks; a discovery network
 * must lie entirely inside ONE of them (networkWithin of the contract), a network covered only by several together is refused too.
 * The typed allowed networks are never widened here.
 */
export function formDiscoveryProblem(parsed: DiscoveryParse, allowCidrs: readonly string[]): FormDiscoveryProblem | null {
  if (parsed.problem !== null) return parsed.problem;
  const outside = parsed.cidrs.filter((cidr) => !allowCidrs.some((allowed) => networkWithin(cidr, allowed)));
  return outside.length > 0 ? { kind: 'not_allowed', items: outside } : null;
}
