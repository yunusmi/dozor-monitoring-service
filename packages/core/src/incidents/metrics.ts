import { cmp, isFiniteNumber, isPositive } from "./types.ts";
import type { Incident, IncidentEventDraft } from "./types.ts";

// MTTA = acked_at - started_at; null until acknowledged.
export function timeToAck(incident: Pick<Incident, "startedAt" | "ackedAt">): number | null {
  return incident.ackedAt === null ? null : incident.ackedAt - incident.startedAt;
}

// MTTR = resolved_at - started_at; null until resolved.
export function timeToResolve(incident: Pick<Incident, "startedAt" | "resolvedAt">): number | null {
  return incident.resolvedAt === null ? null : incident.resolvedAt - incident.startedAt;
}

// Mean of the known values (nulls skipped); null when there is none.
export function meanMs(values: readonly (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  if (known.length === 0) return null;
  return known.reduce((a, b) => a + b, 0) / known.length;
}

export interface Deploy {
  readonly id: string;
  readonly envId: string;
  readonly serviceId: string;
  readonly version: string;
  readonly at: number;
}

export interface DeployLink {
  readonly deployId: string;
  readonly version: string;
  readonly minutesBefore: number;
  readonly event: IncidentEventDraft;
}

export type DeployLinkResult =
  | { readonly status: "linked"; readonly link: DeployLink }
  | { readonly status: "none" }
  | { readonly status: "invalid_params" };

// "Possibly caused by deploy": the latest deploy in the same environment, of a related service, that happened
// at most `windowMs` before the incident started. Q-23 is open (30 min or 2 h), so the window is required.
export function findDeployLink(input: {
  incident: Pick<Incident, "envId" | "startedAt">;
  relatedServiceIds: ReadonlySet<string>;
  deploys: readonly Deploy[];
  windowMs: number;
}): DeployLinkResult {
  const { incident, windowMs } = input;
  if (!isPositive(windowMs) || !isFiniteNumber(incident.startedAt)) return { status: "invalid_params" };
  let best: Deploy | null = null;
  for (const d of input.deploys) {
    const age = incident.startedAt - d.at;
    if (d.envId !== incident.envId || !input.relatedServiceIds.has(d.serviceId)) continue;
    if (!(age >= 0 && age <= windowMs)) continue;
    if (best === null || d.at > best.at || (d.at === best.at && cmp(d.id, best.id) > 0)) best = d;
  }
  if (best === null) return { status: "none" };
  return {
    status: "linked",
    link: {
      deployId: best.id,
      version: best.version,
      minutesBefore: Math.floor((incident.startedAt - best.at) / 60_000),
      event: {
        type: "note",
        at: incident.startedAt,
        actorId: null,
        data: { kind: "possible_deploy", deployId: best.id, version: best.version },
      },
    },
  };
}
