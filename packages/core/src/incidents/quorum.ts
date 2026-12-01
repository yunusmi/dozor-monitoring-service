export type CheckSource = "cloud" | "agent";

// What to do when fewer locations are selected than min_locations (e.g. 1 selected, min 2).
// Either way the situation is reported as `misconfigured`.
//  - "block": the quorum can never be met, the incident is not opened.
//  - "use_available": the quorum is lowered to the number of selected locations.
export type UnderProvisionedPolicy = "block" | "use_available";

export interface QuorumInput {
  readonly source: CheckSource;
  readonly selectedLocations: number;
  readonly failingLocations: number;
  readonly minLocations: number;
  readonly underProvisioned: UnderProvisionedPolicy;
}

export interface QuorumResult {
  readonly confirmed: boolean;
  readonly required: number;
  readonly failing: number;
  readonly misconfigured: boolean;
  readonly applicable: boolean;
}

export function evaluateQuorum(input: QuorumInput): QuorumResult {
  const failing = input.failingLocations;
  if (input.source === "agent") {
    // One agent is one vantage point: the quorum does not apply.
    return { confirmed: failing >= 1, required: 1, failing, misconfigured: false, applicable: false };
  }
  const misconfigured = input.selectedLocations < input.minLocations;
  const required =
    misconfigured && input.underProvisioned === "use_available"
      ? Math.max(1, input.selectedLocations)
      : input.minLocations;
  const confirmed = failing >= required && !(misconfigured && input.underProvisioned === "block");
  return { confirmed, required, failing, misconfigured, applicable: true };
}
