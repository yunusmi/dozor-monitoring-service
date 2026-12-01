import { resolve } from "./fsm.ts";
import type { AckOnResolve, ResolveReason } from "./fsm.ts";
import { evaluateRound } from "./quorum.ts";
import type { QuorumParams, Round } from "./quorum.ts";
import { DAY_MS, isFiniteNumber, isPositive } from "./types.ts";
import type { Expect, Incident, IncidentEventDraft, IncidentPatch, TimerCommand } from "./types.ts";

export interface Closure {
  readonly incidentId: string;
  readonly incident: Incident;
  readonly patch: IncidentPatch;
  readonly expect: Expect;
  readonly events: readonly IncidentEventDraft[];
  readonly timers: readonly TimerCommand[];
  // Per record: whether a recovery message belongs to this closure.
  readonly notifyRecovery: boolean;
}

export interface RecoveryDecision {
  readonly closed: readonly Closure[];
  // At least one closed record wants a recovery message.
  readonly notifyRecovery: boolean;
  readonly skipped: null | "stale_result" | "invalid_input" | "not_recovered";
}

// Q-25: which success closes the incident, judged on the newest round.
//  - any_location: one location answered ok.
//  - all_locations: every location that answered, answered ok.
//  - not_failing_quorum: the round is not a confirmed failure and at least one location answered ok.
export type RecoveryPolicy = "any_location" | "all_locations" | "not_failing_quorum";

export interface CloseParams {
  readonly recoveryPolicy: RecoveryPolicy;
  // Q-31: is recovery sent for records that were opened muted by maintenance.
  readonly recoveryForMaintenance: boolean;
  readonly ackOnResolve: AckOnResolve;
}

export function closeIncident(
  incident: Incident,
  at: number,
  reason: ResolveReason,
  p: { ackOnResolve: AckOnResolve; recoveryForMaintenance: boolean; sendRecovery: boolean },
): Closure | null {
  const r = resolve(incident, { at, actorId: null, reason, ackOnResolve: p.ackOnResolve });
  if (r.kind !== "changed") return null;
  return {
    incidentId: incident.id,
    incident: r.incident,
    patch: r.patch,
    expect: r.expect,
    events: r.events,
    timers: r.timers,
    notifyRecovery: p.sendRecovery && (!incident.maintenance || p.recoveryForMaintenance),
  };
}

function roundRecovered(round: Round, quorum: QuorumParams, policy: RecoveryPolicy): boolean {
  const real = round.results.filter((r) => !quorum.offlineLocations.has(r.location) && r.outcome !== "no_data");
  const anyOk = real.some((r) => r.outcome === "ok");
  if (policy === "any_location") return anyOk;
  if (policy === "all_locations") return real.length > 0 && real.every((r) => r.outcome === "ok");
  return anyOk && evaluateRound(round, quorum).outcome !== "fail";
}

// A successful round closes every open record of the check in that environment. It is decided from the stored
// incidents passed in (not process memory) and is idempotent: already resolved records are skipped. A round
// older than the last processed one, or older than the record's start, changes nothing.
export function decideRecovery(input: {
  at: number;
  check: { readonly id: string; readonly envId: string };
  round: Round;
  quorum: QuorumParams;
  lastProcessedAt: number | null;
  incidents: readonly Incident[];
  params: CloseParams;
}): RecoveryDecision {
  const { round, params } = input;
  const out = (skipped: RecoveryDecision["skipped"]): RecoveryDecision => ({ closed: [], notifyRecovery: false, skipped });
  if (!isFiniteNumber(input.at) || !isFiniteNumber(round.at)) return out("invalid_input");
  if (input.lastProcessedAt !== null && round.at <= input.lastProcessedAt) return out("stale_result");
  if (!roundRecovered(round, input.quorum, params.recoveryPolicy)) return out("not_recovered");
  const closed: Closure[] = [];
  for (const i of input.incidents) {
    if (i.kind !== "check" || i.rootCheckId !== input.check.id || i.envId !== input.check.envId) continue;
    if (round.at < i.startedAt) continue;
    const c = closeIncident(i, input.at, "auto", { ...params, sendRecovery: true });
    if (c !== null) closed.push(c);
  }
  return { closed, notifyRecovery: closed.some((c) => c.notifyRecovery), skipped: null };
}

export interface OrphanCandidate {
  readonly incident: Incident;
  // When the check was deleted or disabled; null = it still exists and is enabled.
  readonly orphanedSince: number | null;
}

export type OrphanDecision =
  | { readonly status: "ok"; readonly closed: readonly Closure[] }
  | { readonly status: "invalid_params" };

// The janitor: open records of a removed/disabled check are closed after `orphanDays` (7 by BUSINESS_LOGIC).
// Invalid numbers fail closed: nothing is closed.
export function decideOrphanClosures(input: {
  at: number;
  orphanDays: number;
  candidates: readonly OrphanCandidate[];
  ackOnResolve: AckOnResolve;
}): OrphanDecision {
  if (!isFiniteNumber(input.at) || !isPositive(input.orphanDays)) return { status: "invalid_params" };
  const limit = input.orphanDays * DAY_MS;
  const closed: Closure[] = [];
  for (const { incident, orphanedSince } of input.candidates) {
    if (!isFiniteNumber(orphanedSince) || input.at - orphanedSince < limit) continue;
    const c = closeIncident(incident, input.at, "orphaned", {
      ackOnResolve: input.ackOnResolve,
      recoveryForMaintenance: false,
      sendRecovery: false,
    });
    if (c !== null) closed.push(c);
  }
  return { status: "ok", closed };
}
