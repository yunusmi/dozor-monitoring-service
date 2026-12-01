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
  // Escalation levels already fired (0 = none); makes a redelivered timer idempotent.
  readonly escalationLevel: number;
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
  | { readonly kind: "cancel"; readonly incidentId: string; readonly name: "escalate" }
  | { readonly kind: "schedule"; readonly incidentId: string; readonly name: "escalate"; readonly at: number };

type PatchKey =
  | "status"
  | "ackedAt"
  | "ackedBy"
  | "resolvedAt"
  | "escalated"
  | "escalationLevel"
  | "escalateAt"
  | "lastNotifiedAt"
  | "lastAlertAt"
  | "severity"
  | "maintenance";
// Fields of the incident row to change; startedAt is deliberately not part of it.
export type IncidentPatch = { -readonly [K in PatchKey]?: Incident[K] };

// The state a decision was made against. The caller applies the patch as a conditional UPDATE
// (WHERE id = ? AND status = ? AND escalation_level = ? AND escalate_at IS NOT DISTINCT FROM ?);
// zero rows updated means someone else got there first and the decision is dropped.
export interface Expect {
  readonly status: IncidentStatus;
  readonly escalationLevel: number;
  readonly escalateAt: number | null;
  readonly lastNotifiedAt: number | null;
}

export function expectOf(i: Incident): Expect {
  return {
    status: i.status,
    escalationLevel: i.escalationLevel,
    escalateAt: i.escalateAt,
    lastNotifiedAt: i.lastNotifiedAt,
  };
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

export const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isPositive = (v: unknown): v is number => isFiniteNumber(v) && v > 0;
export const isCount = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min;

// Plain code-unit comparison: stable and locale independent.
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
