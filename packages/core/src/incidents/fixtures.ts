// Test fixtures; not part of the public API (index.ts does not export it).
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
    lastNotifiedAt: 1_000_000,
    lastAlertAt: 1_000_000,
    escalateAt: null,
    maintenance: false,
    ...over,
  };
}
