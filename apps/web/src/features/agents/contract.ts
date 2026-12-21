// The adapter of T3 to @dozor/contracts for the networks discovery may scan (the boundary of the package, T-114; source.ts still
// imports the package directly and is on the list to migrate). The rule is the contract's own (agents/discovery-networks.ts, T-412):
// the agent applies it at start, POST /agents and the onboarding form O4 apply it too (T-414).
import {
  DEFAULT_ALLOW_CIDRS,
  DISCOVERY_PRIVATE_RANGES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  discoveryNetworksProblem,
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
