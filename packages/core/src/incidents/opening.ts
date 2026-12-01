import type { FlapResult } from "./flapping.ts";
import type { QuorumResult } from "./quorum.ts";
import type { Incident, IncidentEventDraft, IncidentPatch, Severity, TimerCommand } from "./types.ts";

export interface CheckRef {
  readonly id: string;
  readonly serviceId: string;
  readonly envId: string;
  readonly severity: Severity;
}

// Either the dependency graph (service -> services it depends on), or a root already resolved by the caller.
export type DependencyInput =
  | { readonly kind: "graph"; readonly dependsOn: ReadonlyMap<string, readonly string[]> }
  | { readonly kind: "resolved"; readonly rootIncidentId: string | null };

export interface MaintenanceWindow {
  readonly startsAt: number;
  readonly endsAt: number;
  readonly serviceIds: readonly string[];
  readonly suppressAlerts: boolean;
}

// Q-16 is open: whether a Warning -> Critical raise on an open incident changes it, and whether it notifies at once.
export type SeverityRaisePolicy =
  | { readonly mode: "ignore" }
  | { readonly mode: "raise"; readonly notifyImmediately: boolean };

export interface OpenParams {
  readonly severityRaise: SeverityRaisePolicy;
  // Delay of the first escalation level; null = no policy, nothing is scheduled.
  readonly escalationDelayMs: number | null;
}

export interface OpenInput {
  readonly at: number;
  readonly check: CheckRef;
  // True when the check runs on an agent that is offline: its results are no_data and never alert.
  readonly agentOffline: boolean;
  readonly flap: FlapResult;
  readonly quorum: QuorumResult;
  readonly openIncidents: readonly Incident[];
  readonly dependency: DependencyInput;
  // Occurrences of repeating windows are expanded by the caller.
  readonly maintenanceWindows: readonly MaintenanceWindow[];
  readonly newIncidentId: string;
  readonly params: OpenParams;
}

export interface AlertUpsert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly at: number;
}

export type NoneReason =
  | "agent_no_data"
  | "flapping_not_tripped"
  | "flapping_invalid_params"
  | "quorum_not_confirmed"
  | "quorum_misconfigured";

interface DecisionBase {
  // Reported on every decision: fewer locations selected than min_locations.
  readonly quorumMisconfigured: boolean;
}

export type OpenDecision =
  | (DecisionBase & { readonly action: "none"; readonly reason: NoneReason })
  | (DecisionBase & {
      readonly action: "update_last_alert";
      readonly incidentId: string;
      readonly patch: IncidentPatch;
      readonly events: readonly IncidentEventDraft[];
      readonly notify: boolean;
    })
  | (DecisionBase & {
      readonly action: "group";
      readonly incidentId: string;
      readonly alert: AlertUpsert;
      readonly events: readonly IncidentEventDraft[];
      readonly notify: false;
    })
  | (DecisionBase & {
      readonly action: "open";
      readonly incident: Incident;
      readonly alert: AlertUpsert;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly notify: boolean;
    });

export function isSuppressedByMaintenance(
  windows: readonly MaintenanceWindow[],
  serviceId: string,
  at: number,
): boolean {
  return windows.some(
    (w) => w.suppressAlerts && w.startsAt <= at && at < w.endsAt && w.serviceIds.includes(serviceId),
  );
}

// Every service reachable through "depends on" edges, excluding the start. Safe on cycles.
export function transitiveDependencies(
  dependsOn: ReadonlyMap<string, readonly string[]>,
  serviceId: string,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = [...(dependsOn.get(serviceId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next)) continue;
    seen.add(next);
    stack.push(...(dependsOn.get(next) ?? []));
  }
  seen.delete(serviceId);
  return seen;
}

const isOpen = (i: Incident): boolean => i.status !== "resolved";

function findRootIncident(input: OpenInput): Incident | null {
  const { check, openIncidents, dependency } = input;
  const open = openIncidents.filter((i) => isOpen(i) && i.kind === "check" && i.envId === check.envId);
  if (dependency.kind === "resolved") {
    if (dependency.rootIncidentId === null) return null;
    return open.find((i) => i.id === dependency.rootIncidentId) ?? null;
  }
  const upstream = transitiveDependencies(dependency.dependsOn, check.serviceId);
  const candidates = open.filter((i) => i.rootServiceId !== null && upstream.has(i.rootServiceId));
  // The root cause is the most upstream failed service: one that does not depend on another candidate.
  const roots = candidates.filter((c) => {
    if (c.rootServiceId === null) return false;
    const deps = transitiveDependencies(dependency.dependsOn, c.rootServiceId);
    return !candidates.some((o) => o.rootServiceId !== null && o.rootServiceId !== c.rootServiceId && deps.has(o.rootServiceId));
  });
  const pool = roots.length > 0 ? roots : candidates; // a cycle leaves no clear root: fall back to all
  return [...pool].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))[0] ?? null;
}

// BUSINESS_LOGIC 4 "Opening", after the flapping and quorum rules. An own open incident of the check wins
// over grouping so that the one-open-per-check/env invariant never gets a second row.
export function decideOpening(input: OpenInput): OpenDecision {
  const { at, check, flap, quorum, params } = input;
  const base: DecisionBase = { quorumMisconfigured: quorum.misconfigured };
  if (input.agentOffline) return { ...base, action: "none", reason: "agent_no_data" };
  if (flap.status === "invalid_params") return { ...base, action: "none", reason: "flapping_invalid_params" };
  if (flap.status !== "tripped") return { ...base, action: "none", reason: "flapping_not_tripped" };
  if (!quorum.confirmed) {
    const reason = quorum.misconfigured ? "quorum_misconfigured" : "quorum_not_confirmed";
    return { ...base, action: "none", reason };
  }

  const own = input.openIncidents.find(
    (i) => isOpen(i) && i.kind === "check" && i.rootCheckId === check.id && i.envId === check.envId,
  );
  if (own !== undefined) {
    const patch: IncidentPatch = { lastAlertAt: at };
    const events: IncidentEventDraft[] = [];
    let notify = false;
    if (params.severityRaise.mode === "raise" && own.severity === "warning" && check.severity === "critical") {
      patch.severity = "critical";
      events.push({ type: "note", at, actorId: null, data: { kind: "severity_raised", from: "warning", to: "critical" } });
      notify = params.severityRaise.notifyImmediately && !own.maintenance;
      if (notify) {
        patch.lastNotifiedAt = at;
        events.push({ type: "notified", at, actorId: null, data: { reason: "severity_raised" } });
      }
    }
    return { ...base, action: "update_last_alert", incidentId: own.id, patch, events, notify };
  }

  const root = findRootIncident(input);
  if (root !== null) {
    return {
      ...base,
      action: "group",
      incidentId: root.id,
      alert: { incidentId: root.id, checkId: check.id, at },
      events: [{ type: "grouped", at, actorId: null, data: { checkId: check.id, serviceId: check.serviceId } }],
      notify: false,
    };
  }

  const suppressed = isSuppressedByMaintenance(input.maintenanceWindows, check.serviceId, at);
  const notify = !suppressed;
  const escalateAt = notify && params.escalationDelayMs !== null ? at + params.escalationDelayMs : null;
  const incident: Incident = {
    id: input.newIncidentId,
    kind: "check",
    envId: check.envId,
    rootCheckId: check.id,
    rootServiceId: check.serviceId,
    agentId: null,
    severity: check.severity,
    status: "triggered",
    startedAt: at,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    lastNotifiedAt: notify ? at : null,
    lastAlertAt: at,
    escalateAt,
    maintenance: suppressed,
  };
  const events: IncidentEventDraft[] = [
    { type: "opened", at, actorId: null, data: { checkId: check.id, severity: check.severity, maintenance: suppressed } },
  ];
  if (notify) events.push({ type: "notified", at, actorId: null, data: { reason: "opened" } });
  const timers: TimerCommand[] =
    escalateAt === null ? [] : [{ kind: "schedule", incidentId: incident.id, name: "escalate", at: escalateAt }];
  return {
    ...base,
    action: "open",
    incident,
    alert: { incidentId: incident.id, checkId: check.id, at },
    events,
    timers,
    notify,
  };
}
