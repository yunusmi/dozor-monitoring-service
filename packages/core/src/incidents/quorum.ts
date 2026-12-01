import { isCount } from "./types.ts";
import type { RunOutcome } from "./flapping.ts";

// Stream contract. The scheduler produces one Round per check run: every selected location (cloud regions and/or
// the agent) reports one result for the same scheduled tick. Flapping counts rounds, quorum is judged inside a
// round, and recovery looks at the newest round, so all three are tied to the same runs.
// Results of an agent that is offline must arrive as no_data (or be listed in `offlineLocations`).
export interface LocationResult {
  readonly location: string;
  readonly source: "cloud" | "agent";
  readonly outcome: RunOutcome;
}

export interface Round {
  readonly at: number;
  readonly results: readonly LocationResult[];
}

// What to do when fewer cloud locations are selected than min_locations (e.g. 1 selected, min 2).
// Either way the situation is reported as `misconfigured`.
//  - "block": the quorum can never be met, the incident is not opened.
//  - "use_available": the quorum is lowered to the number of selected locations.
export type UnderProvisionedPolicy = "block" | "use_available";

export interface QuorumParams {
  readonly selectedCloudLocations: number;
  readonly minLocations: number;
  readonly underProvisioned: UnderProvisionedPolicy;
  // Locations whose results are treated as no_data (agent offline).
  readonly offlineLocations: ReadonlySet<string>;
}

export type QuorumResult =
  | {
      readonly status: "confirmed" | "not_confirmed";
      readonly required: number;
      readonly failing: number;
      readonly misconfigured: boolean;
    }
  | { readonly status: "invalid_params" };

export interface RoundEvaluation {
  // "fail" only when the failure is confirmed; an unconfirmed failure counts as "ok" for flapping.
  readonly outcome: RunOutcome;
  readonly quorum: QuorumResult;
  // Failing results before the quorum was applied.
  readonly rawFailing: number;
}

function validParams(p: QuorumParams): boolean {
  return (
    isCount(p.minLocations, 1) &&
    isCount(p.selectedCloudLocations, 0) &&
    (p.underProvisioned === "block" || p.underProvisioned === "use_available")
  );
}

// Cloud failures need min_locations points; an agent is a single vantage point and is not subject to the quorum.
export function evaluateRound(round: Round, params: QuorumParams): RoundEvaluation {
  if (!validParams(params)) return { outcome: "no_data", quorum: { status: "invalid_params" }, rawFailing: 0 };
  const real = round.results
    .map((r) => (params.offlineLocations.has(r.location) ? { ...r, outcome: "no_data" as const } : r))
    .filter((r) => r.outcome !== "no_data");
  if (real.length === 0) {
    return { outcome: "no_data", quorum: { status: "not_confirmed", required: 0, failing: 0, misconfigured: false }, rawFailing: 0 };
  }
  const cloudFailing = real.filter((r) => r.source === "cloud" && r.outcome === "fail").length;
  const agentFailing = real.filter((r) => r.source === "agent" && r.outcome === "fail").length;
  const selected = params.selectedCloudLocations;
  const misconfigured = selected > 0 && selected < params.minLocations;
  const required = misconfigured && params.underProvisioned === "use_available" ? selected : params.minLocations;
  const cloudOk = cloudFailing >= required && !(misconfigured && params.underProvisioned === "block");
  const confirmed = agentFailing >= 1 || cloudOk;
  const failing = cloudFailing + agentFailing;
  return {
    outcome: confirmed ? "fail" : "ok",
    quorum: { status: confirmed ? "confirmed" : "not_confirmed", required: agentFailing >= 1 ? 1 : required, failing, misconfigured },
    rawFailing: failing,
  };
}
