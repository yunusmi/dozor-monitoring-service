// Shared shapes of the incident engine. Time is epoch milliseconds, ids are opaque strings.
export type Severity = "warning" | "critical";
export type IncidentStatus = "triggered" | "acknowledged" | "resolved";
export type IncidentKind = "check" | "agent_offline";

export interface Incident {
  readonly id: string;
  readonly kind: IncidentKind;
  readonly envId: string;
  readonly rootCheckId: string | null;
  readonly rootServiceId: string | null;
  readonly agentId: string | null;
  readonly severity: Severity;
  readonly status: IncidentStatus;
  readonly startedAt: number;
  readonly ackedAt: number | null;
  readonly ackedBy: string | null;
  readonly resolvedAt: number | null;
  readonly escalated: boolean;
  readonly lastNotifiedAt: number | null;
  readonly lastAlertAt: number | null;
  readonly escalateAt: number | null;
  // The "maintenance" label: opened inside a suppressing window, nobody was notified.
  readonly maintenance: boolean;
}

export type EventType =
  | "opened"
  | "notified"
  | "acked"
  | "escalated"
  | "note"
  | "status_page"
  | "resolved"
  | "grouped";

export type EventData = Readonly<Record<string, string | number | boolean | null>>;

// A row to append to incident_events.
export interface IncidentEventDraft {
  readonly type: EventType;
  readonly at: number;
  readonly actorId: string | null;
  readonly data: EventData;
}

// Deferred jobs are keyed by incident id, so "cancel_all" is atomic with the status change.
export type TimerCommand =
  | { readonly kind: "cancel_all"; readonly incidentId: string }
  | { readonly kind: "schedule"; readonly incidentId: string; readonly name: "escalate"; readonly at: number };

// Fields of the incident row to change; startedAt is deliberately not part of it.
type PatchKey =
  | "status"
  | "ackedAt"
  | "ackedBy"
  | "resolvedAt"
  | "escalated"
  | "escalateAt"
  | "lastNotifiedAt"
  | "lastAlertAt"
  | "severity";
export type IncidentPatch = { -readonly [K in PatchKey]?: Incident[K] };

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
