import { evaluateFlapping } from "./flapping.ts";
import type { FlapParams, RunOutcome } from "./flapping.ts";
import { isSuppressedByMaintenance } from "./maintenance.ts";
import type { MaintenanceWindow } from "./maintenance.ts";
import { evaluateRound } from "./quorum.ts";
import type { QuorumParams, QuorumResult, Round } from "./quorum.ts";
import { cmp, expectOf, isFiniteNumber, isPositive } from "./types.ts";
import type { Expect, Incident, IncidentEventDraft, IncidentPatch, Severity, TimerCommand } from "./types.ts";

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

// Q-16: whether a Warning -> Critical raise on an open incident changes it, and whether it notifies at once.
export type SeverityRaisePolicy =
  | { readonly mode: "ignore" }
  | { readonly mode: "raise"; readonly notifyImmediately: boolean };

// Every field is an open product decision; none has a default.
export interface OpenParams {
  readonly severityRaise: SeverityRaisePolicy; // Q-16
  // Delay of the first escalation level; null = no policy, nothing is scheduled.
  readonly escalationDelayMs: number | null;
  // Q-27: after an incident closes, "restart" ignores older rounds, "keep" lets them count again.
  readonly windowAfterClose: "restart" | "keep";
  // Q-31: a check that already has its own open incident while a dependency fails.
  readonly ownVsGrouping: "own_first" | "group_first";
  // Q-29: a root that is muted by maintenance while the new alert is not in a window.
  readonly groupIntoMutedRoot: "group" | "open_own";
  // Q-28: a critical alert grouped into a warning or acknowledged root.
  readonly criticalIntoQuietRoot: "silent" | "notify";
  // Whether A -> B -> C groups A into C's incident while B itself is healthy.
  readonly groupThroughHealthyService: boolean;
}

export interface ExistingAlert {
  readonly incidentId: string;
  readonly checkId: string;
}

export interface OpenInput {
  // Processing time; becomes started_at of a new incident.
  readonly at: number;
  readonly check: CheckRef;
  // Recent rounds of the check in this environment, oldest -> newest; the last one is the current run.
  readonly rounds: readonly Round[];
  readonly quorum: QuorumParams;
  readonly flap: FlapParams;
  // Time of the newest round already processed; an older or equal one changes nothing.
  readonly lastProcessedAt: number | null;
  // resolved_at of the check's most recent closed incident (for windowAfterClose).
  readonly lastClosedAt: number | null;
  readonly openIncidents: readonly Incident[];
  readonly existingAlerts: readonly ExistingAlert[];
  readonly dependency: DependencyInput;
  readonly maintenanceWindows: readonly MaintenanceWindow[];
  readonly newIncidentId: string;
  readonly params: OpenParams;
}

// Upsert of incident_alerts(incident_id, check_id, first_at, last_at, count).
export interface AlertUpsert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly at: number;
  readonly isNew: boolean;
}

export type NoneReason =
  | "invalid_input"
  | "stale_result"
  | "current_run_not_failed"
  | "flapping_not_tripped"
  | "flapping_invalid_params"
  | "quorum_not_confirmed"
  | "quorum_misconfigured"
  | "quorum_invalid_params";

interface DecisionBase {
  // Reported on every decision: fewer cloud locations selected than min_locations.
  readonly quorumMisconfigured: boolean;
}

interface Touch extends DecisionBase {
  readonly incidentId: string;
  readonly incident: Incident;
  readonly patch: IncidentPatch;
  readonly expect: Expect;
  readonly alert: AlertUpsert;
  readonly events: readonly IncidentEventDraft[];
  readonly notify: boolean;
}

export type OpenDecision =
  | (DecisionBase & { readonly action: "none"; readonly reason: NoneReason })
  | (Touch & { readonly action: "update_last_alert" })
  | (Touch & { readonly action: "group" })
  | (DecisionBase & {
      readonly action: "open";
      readonly incident: Incident;
      readonly alert: AlertUpsert;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly notify: boolean;
    });

// Services reachable through "depends on" edges, excluding the start. Safe on cycles. A service is expanded
// further only if `expand` allows it (used to stop at healthy services).
export function transitiveDependencies(
  dependsOn: ReadonlyMap<string, readonly string[]>,
  serviceId: string,
  expand: (service: string) => boolean = () => true,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = [...(dependsOn.get(serviceId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next)) continue;
    seen.add(next);
    if (expand(next)) stack.push(...(dependsOn.get(next) ?? []));
  }
  seen.delete(serviceId);
  return seen;
}

const isOpen = (i: Incident): boolean => i.status !== "resolved";

function findRootIncident(input: OpenInput, open: readonly Incident[]): Incident | null {
  const { check, dependency, params } = input;
  if (dependency.kind === "resolved") {
    if (dependency.rootIncidentId === null) return null;
    return open.find((i) => i.id === dependency.rootIncidentId) ?? null;
  }
  const failed = new Set(open.map((i) => i.rootServiceId).filter((s): s is string => s !== null));
  const reach = transitiveDependencies(
    dependency.dependsOn,
    check.serviceId,
    params.groupThroughHealthyService ? () => true : (s) => failed.has(s),
  );
  const candidates = open.filter((i) => i.rootServiceId !== null && i.rootServiceId !== check.serviceId && reach.has(i.rootServiceId));
  // The root cause is the most upstream failed service: one that does not depend on another candidate.
  const roots = candidates.filter((c) => {
    if (c.rootServiceId === null) return false;
    const deps = transitiveDependencies(dependency.dependsOn, c.rootServiceId);
    return !candidates.some((o) => o.rootServiceId !== null && o.rootServiceId !== c.rootServiceId && deps.has(o.rootServiceId));
  });
  const pool = roots.length > 0 ? roots : candidates; // a cycle leaves no clear root: fall back to all
  return [...pool].sort((a, b) => a.startedAt - b.startedAt || cmp(a.id, b.id))[0] ?? null;
}

// Patch/events/notify for an alert that lands on an already open incident (own or a grouping root).
function touch(
  target: Incident,
  check: CheckRef,
  at: number,
  params: OpenParams,
  opts: { muted: boolean; quietRule: boolean },
): { patch: IncidentPatch; events: IncidentEventDraft[]; notify: boolean } {
  const patch: IncidentPatch = { lastAlertAt: at };
  const events: IncidentEventDraft[] = [];
  let raised = false;
  if (params.severityRaise.mode === "raise" && target.severity === "warning" && check.severity === "critical") {
    patch.severity = "critical";
    raised = true;
    events.push({ type: "note", at, actorId: null, data: { kind: "severity_raised", from: "warning", to: "critical" } });
  }
  const quiet = target.severity === "warning" || target.status === "acknowledged";
  let reason: string | null = null;
  if (!opts.muted) {
    if (raised && params.severityRaise.mode === "raise" && params.severityRaise.notifyImmediately) reason = "severity_raised";
    else if (opts.quietRule && check.severity === "critical" && quiet && params.criticalIntoQuietRoot === "notify") {
      reason = "critical_in_quiet_root";
    }
  }
  if (reason !== null) {
    patch.lastNotifiedAt = at;
    events.push({ type: "notified", at, actorId: null, data: { reason } });
  }
  return { patch, events, notify: reason !== null };
}

function validParams(p: OpenParams): boolean {
  return (
    (p.escalationDelayMs === null || isPositive(p.escalationDelayMs)) &&
    (p.severityRaise.mode === "ignore" || p.severityRaise.mode === "raise")
  );
}

// BUSINESS_LOGIC 4 "Opening": flapping and quorum over the same rounds, only on a failed current run.
export function decideOpening(input: OpenInput): OpenDecision {
  const { at, check, params } = input;
  const none = (reason: NoneReason, quorum?: QuorumResult): OpenDecision => ({
    action: "none",
    reason,
    quorumMisconfigured: quorum !== undefined && quorum.status !== "invalid_params" && quorum.misconfigured,
  });
  const current = input.rounds[input.rounds.length - 1];
  if (!isFiniteNumber(at) || !validParams(params) || current === undefined || !isFiniteNumber(current.at)) {
    return none("invalid_input");
  }
  if (input.lastProcessedAt !== null && current.at <= input.lastProcessedAt) return none("stale_result");

  const evaluated = input.rounds.map((r) => ({ at: r.at, ...evaluateRound(r, input.quorum) }));
  const cur = evaluated[evaluated.length - 1];
  if (cur === undefined) return none("invalid_input");
  if (cur.quorum.status === "invalid_params") return none("quorum_invalid_params");
  if (cur.outcome !== "fail") {
    if (cur.rawFailing > 0) return none(cur.quorum.misconfigured ? "quorum_misconfigured" : "quorum_not_confirmed", cur.quorum);
    return none("current_run_not_failed", cur.quorum);
  }
  const closedAt = input.lastClosedAt;
  const counted: RunOutcome[] = evaluated
    .filter((e) => params.windowAfterClose === "keep" || closedAt === null || e.at > closedAt)
    .map((e) => e.outcome);
  const flap = evaluateFlapping(counted, input.flap);
  if (flap.status === "invalid_params") return none("flapping_invalid_params", cur.quorum);
  if (flap.status !== "tripped") return none("flapping_not_tripped", cur.quorum);

  const base: DecisionBase = { quorumMisconfigured: cur.quorum.misconfigured };
  const open = input.openIncidents.filter((i) => isOpen(i) && i.kind === "check" && i.envId === check.envId);
  const own = open.find((i) => i.rootCheckId === check.id);
  const checkSuppressed = isSuppressedByMaintenance(input.maintenanceWindows, check.serviceId, at);
  const alertFor = (incidentId: string): AlertUpsert => ({
    incidentId,
    checkId: check.id,
    at,
    isNew: !input.existingAlerts.some((a) => a.incidentId === incidentId && a.checkId === check.id),
  });

  let root: Incident | null = null;
  if (own === undefined || params.ownVsGrouping === "group_first") {
    root = findRootIncident(input, open.filter((i) => i.id !== own?.id));
    if (root !== null && root.maintenance && !checkSuppressed && params.groupIntoMutedRoot === "open_own") root = null;
  }

  if (root !== null) {
    const t = touch(root, check, at, params, { muted: root.maintenance || checkSuppressed, quietRule: true });
    const alert = alertFor(root.id);
    const events = [...(alert.isNew ? [groupedEvent(at, check)] : []), ...t.events];
    return { ...base, action: "group", incidentId: root.id, incident: { ...root, ...t.patch }, patch: t.patch, expect: expectOf(root), alert, events, notify: t.notify };
  }

  if (own !== undefined) {
    const t = touch(own, check, at, params, { muted: own.maintenance, quietRule: false });
    return { ...base, action: "update_last_alert", incidentId: own.id, incident: { ...own, ...t.patch }, patch: t.patch, expect: expectOf(own), alert: alertFor(own.id), events: t.events, notify: t.notify };
  }

  const notify = !checkSuppressed;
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
    escalationLevel: 0,
    lastNotifiedAt: notify ? at : null,
    lastAlertAt: at,
    escalateAt,
    maintenance: checkSuppressed,
  };
  const events: IncidentEventDraft[] = [
    { type: "opened", at, actorId: null, data: { checkId: check.id, severity: check.severity, maintenance: checkSuppressed } },
  ];
  if (notify) events.push({ type: "notified", at, actorId: null, data: { reason: "opened" } });
  const timers: TimerCommand[] =
    escalateAt === null ? [] : [{ kind: "schedule", incidentId: incident.id, name: "escalate", at: escalateAt }];
  return { ...base, action: "open", incident, alert: { incidentId: incident.id, checkId: check.id, at, isNew: true }, events, timers, notify };
}

const groupedEvent = (at: number, check: CheckRef): IncidentEventDraft => ({
  type: "grouped",
  at,
  actorId: null,
  data: { checkId: check.id, serviceId: check.serviceId },
});
