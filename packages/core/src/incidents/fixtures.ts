// Test fixtures; not part of the public API (index.ts does not export it).
import type { RunOutcome } from "./flapping.ts";
import type { LocationResult, QuorumParams, Round } from "./quorum.ts";
import type { Incident } from "./types.ts";

export function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: "inc-1",
    kind: "check",
    envId: "prod",
    rootCheckId: "chk-1",
    rootServiceId: "svc-1",
    agentId: null,
    severity: "critical",
    status: "triggered",
    startedAt: 1_000_000,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    lastNotifiedAt: 1_000_000,
    lastAlertAt: 1_000_000,
    escalateAt: null,
    maintenance: false,
    ...over,
  };
}

export const quorumParams = (over: Partial<QuorumParams> = {}): QuorumParams => ({
  selectedCloudLocations: 3,
  minLocations: 2,
  underProvisioned: "block",
  offlineLocations: new Set(),
  ...over,
});

const outcomeOf = (c: string): RunOutcome => (c === "F" ? "fail" : c === "." ? "ok" : "no_data");

// One round with the given outcome per cloud location, e.g. cloudRound(10, "F.F") -> l0 fail, l1 ok, l2 fail.
export function cloudRound(at: number, spec: string): Round {
  const results: LocationResult[] = [...spec].map((c, i) => ({ location: `l${i}`, source: "cloud", outcome: outcomeOf(c) }));
  return { at, results };
}

// A sequence of rounds in which all three cloud locations agree: F fail, "." ok, x no_data.
// Round i happens at start + i * 1000.
export function seq(spec: string, start = 1000): Round[] {
  return [...spec].map((c, i) => cloudRound(start + i * 1000, c.repeat(3)));
}
