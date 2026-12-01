import { resolve } from "./fsm.ts";
import type { RunOutcome } from "./flapping.ts";
import type { Incident, IncidentEventDraft, IncidentPatch, TimerCommand } from "./types.ts";
import { DAY_MS } from "./types.ts";

export interface Closure {
  readonly incidentId: string;
  readonly incident: Incident;
  readonly patch: IncidentPatch;
  readonly events: readonly IncidentEventDraft[];
  readonly timers: readonly TimerCommand[];
}

export interface RecoveryDecision {
  readonly closed: readonly Closure[];
  // Only when at least one record was really closed. Records opened under maintenance never notified anyone,
  // so closing only those does not send recovery either.
  readonly notifyRecovery: boolean;
}

function closure(incident: Incident, at: number, reason: "auto" | "orphaned"): Closure | null {
  const r = resolve(incident, { at, actorId: null, reason });
  if (r.kind !== "changed") return null;
  return { incidentId: incident.id, incident: r.incident, patch: r.patch, events: r.events, timers: r.timers };
}

// A successful run closes every open record of the check in that environment. It is decided from the stored
// incidents passed in (not process memory) and is idempotent: already resolved records are skipped.
export function decideRecovery(input: {
  at: number;
  check: { readonly id: string; readonly envId: string };
  run: RunOutcome;
  incidents: readonly Incident[];
}): RecoveryDecision {
  if (input.run !== "ok") return { closed: [], notifyRecovery: false };
  const closed: Closure[] = [];
  for (const i of input.incidents) {
    if (i.kind !== "check" || i.rootCheckId !== input.check.id || i.envId !== input.check.envId) continue;
    const c = closure(i, input.at, "auto");
    if (c !== null) closed.push(c);
  }
  return { closed, notifyRecovery: closed.some((c) => !c.incident.maintenance) };
}

export interface OrphanCandidate {
  readonly incident: Incident;
  // When the check was deleted or disabled; null = it still exists and is enabled.
  readonly orphanedSince: number | null;
}

// The janitor: open records of a removed/disabled check are closed after `orphanDays` (7 by BUSINESS_LOGIC).
export function decideOrphanClosures(input: {
  at: number;
  orphanDays: number;
  candidates: readonly OrphanCandidate[];
}): readonly Closure[] {
  if (!(input.orphanDays > 0)) return [];
  const limit = input.orphanDays * DAY_MS;
  const out: Closure[] = [];
  for (const { incident, orphanedSince } of input.candidates) {
    if (orphanedSince === null || input.at - orphanedSince < limit) continue;
    const c = closure(incident, input.at, "orphaned");
    if (c !== null) out.push(c);
  }
  return out;
}
