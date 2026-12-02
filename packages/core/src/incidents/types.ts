// Shared shapes of the incident engine. Time is epoch milliseconds, ids are opaque non-empty strings.
// Two clocks exist and no rule compares them (round.ts only rejects a round that lies in the future): the processing clock (`at`, startedAt, ackedAt, resolvedAt,
// lastNotifiedAt, escalateAt, maintenance windows) and the round clock (Round.at, openedRoundAt, closedRoundAt, RoundCursor).
export type Severity = 'warning' | 'critical';
export type IncidentStatus = 'triggered' | 'acknowledged' | 'resolved';
export type IncidentKind = 'check' | 'agent_offline';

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
  // 0-based index of the last escalation step sent in the whole plan; 0 = only the opening notification (see escalation.ts).
  readonly escalationLevel: number;
  readonly lastNotifiedAt: number | null;
  readonly lastAlertAt: number | null;
  readonly escalateAt: number | null;
  // The "maintenance" label: opened inside a suppressing window, nobody was notified.
  readonly maintenance: boolean;
  // The own incident of a check whose failure is now carried by this dependency incident: its timers and repeats are off.
  readonly groupedInto: string | null;
  // Round clock: the round that opened the incident and the newest round known when it was closed. null for agent incidents.
  readonly openedRoundAt: number | null;
  readonly closedRoundAt: number | null;
}

export type EventType = 'opened' | 'notified' | 'acked' | 'escalated' | 'note' | 'status_page' | 'resolved' | 'grouped';

export type EventData = Readonly<Record<string, string | number | boolean | null>>;

// A row to append to incident_events.
export interface IncidentEventDraft {
  readonly type: EventType;
  readonly at: number;
  readonly actorId: string | null;
  readonly data: EventData;
}

// Deferred jobs are keyed by incident id, so "cancel_all" is atomic with the status change.
// `index` is the escalation step the timer is for.
export type TimerCommand =
  | { readonly kind: 'cancel_all'; readonly incidentId: string }
  | { readonly kind: 'cancel'; readonly incidentId: string; readonly name: 'escalate' }
  | {
      readonly kind: 'schedule';
      readonly incidentId: string;
      readonly name: 'escalate';
      readonly at: number;
      readonly index: number;
    };

export type PatchKey =
  | 'status'
  | 'ackedAt'
  | 'ackedBy'
  | 'resolvedAt'
  | 'escalated'
  | 'escalationLevel'
  | 'escalateAt'
  | 'lastNotifiedAt'
  | 'lastAlertAt'
  | 'severity'
  | 'maintenance'
  | 'groupedInto'
  | 'closedRoundAt';
// Columns of the incident row to change; startedAt and openedRoundAt are deliberately not part of it.
export type IncidentPatch = { -readonly [K in PatchKey]?: Incident[K] };

// The columns a decision depends on, with the values it was made against. The caller writes the patch as ONE conditional
// UPDATE, in the same transaction as the events, timers, alerts, cursor and outbox rows of the decision:
//   UPDATE incidents SET <patch> WHERE id = ? AND <column> IS NOT DISTINCT FROM <value>   -- for every key PRESENT here
// An absent key is not compared. Zero rows updated is a conflict, and a conflict means "reload and decide again": roll back
// everything, send nothing, read the rows anew and call the decision with them. It is never "drop it" and never "re-apply".
// A database deadlock or serialization error is a conflict too.
//   ack, resolve         status
//   repeat               status, severity, maintenance, groupedInto, lastNotifiedAt
//   escalate, stop,      status, escalationLevel, escalateAt, maintenance, groupedInto, lastNotifiedAt
//   rearm
//   lift                 the same as escalate
//   update, group (root) status, severity, maintenance, groupedInto;
//                        with a notification also escalationLevel, escalateAt, lastNotifiedAt
//   absorb (own row)     status, severity, escalateAt, groupedInto, lastNotifiedAt
export type ExpectKey =
  'status' | 'severity' | 'escalationLevel' | 'escalateAt' | 'lastNotifiedAt' | 'maintenance' | 'groupedInto';
export type Expect = { readonly [K in ExpectKey]?: Incident[K] };

export function expectOf(i: Incident, ...keys: readonly ExpectKey[]): Expect {
  let out: Expect = {};
  for (const key of keys) out = { ...out, [key]: i[key] };
  return out;
}

// A conditional change of one existing incident row.
export interface IncidentChange {
  readonly incidentId: string;
  // The row after the change.
  readonly incident: Incident;
  readonly patch: IncidentPatch;
  readonly expect: Expect;
  readonly events: readonly IncidentEventDraft[];
  readonly timers: readonly TimerCommand[];
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

export const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export const isPositive = (v: unknown): v is number => isFiniteNumber(v) && v > 0;
export const isCount = (v: unknown, min: number): v is number => isFiniteNumber(v) && Number.isInteger(v) && v >= min;
// null is a value ("none"); undefined is a forgotten field and is never accepted.
export const isNullOr = (v: unknown, test: (x: unknown) => boolean): boolean => v === null || test(v);
export const isId = (v: unknown): v is string => typeof v === 'string' && v !== '';
export const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
export const oneOf = (v: unknown, ...allowed: readonly string[]): boolean => typeof v === 'string' && allowed.includes(v);

// The name of the first entry that is not valid, null when all are.
export function firstInvalid(checks: readonly (readonly [field: string, valid: boolean])[]): string | null {
  return checks.find(([, valid]) => !valid)?.[0] ?? null;
}

// A row read from the database: a missing column (undefined) or a NaN must not pass for a value. Every decision checks only
// the columns it reads, so a broken column it does not need never blocks it: an ack and a resolve need the id and the status
// alone, and a person can always end an incident whatever else is broken in its row.
const COLUMN: { readonly [K in keyof Incident]?: (v: unknown) => boolean } = {
  id: isId,
  kind: (v) => oneOf(v, 'check', 'agent_offline'),
  severity: (v) => oneOf(v, 'warning', 'critical'),
  status: (v) => oneOf(v, 'triggered', 'acknowledged', 'resolved'),
  startedAt: isFiniteNumber,
  lastNotifiedAt: (v) => isNullOr(v, isFiniteNumber),
  escalateAt: (v) => isNullOr(v, isFiniteNumber),
  openedRoundAt: (v) => isNullOr(v, isFiniteNumber),
  escalationLevel: (v) => isCount(v, 0),
  maintenance: isBool,
  groupedInto: (v) => isNullOr(v, isId),
};

// The first column of `columns` that is broken, null when all are sound; the id and the status are always checked.
export function brokenColumn(i: Incident, ...columns: readonly (keyof Incident)[]): string | null {
  for (const c of ['id', 'status', ...columns] as const) {
    const test = COLUMN[c];
    if (test !== undefined && !test(i[c])) return `incident.${c}`;
  }
  return null;
}

// The columns a decision that may notify or escalate reads.
export const SPEAKING: readonly (keyof Incident)[] = [
  'severity',
  'escalationLevel',
  'escalateAt',
  'lastNotifiedAt',
  'maintenance',
  'groupedInto',
];

export function isValidIncident(i: Incident): boolean {
  return brokenColumn(i, 'kind', 'startedAt', 'openedRoundAt', ...SPEAKING) === null;
}

// Clocks of two hosts may disagree by this much; an instant further in the future than that is a broken one.
export const MAX_CLOCK_SKEW_MS = 10 * MINUTE_MS;
// The longest wait between two escalation steps (core/oncall: a delay or a pause of at most 1440 minutes). An escalate_at
// further away than that (and the skew) is broken and is treated as due.
export const MAX_ESCALATION_WAIT_MS = DAY_MS;

// What the escalation policy says about the wait after the step that is being sent (index 0 at an opening or a lift):
//  - "none": the incident has no policy, nothing is armed;
//  - "gap": wait this long, 0 included (core/oncall gives it);
//  - "unknown": the policy could not be loaded or is stale or invalid. The decision is made anyway (an escalation problem
//    never stops an incident from opening or closing): the timer is armed for "now", and the timer path asks for the policy
//    again and leaves the timer due while it still fails (see escalation.ts, item 6).
export type EscalationGap =
  { readonly kind: 'none' } | { readonly kind: 'gap'; readonly ms: number } | { readonly kind: 'unknown' };

export const isGapMs = (v: unknown): v is number => isFiniteNumber(v) && v >= 0 && v <= MAX_ESCALATION_WAIT_MS;

// When to arm the timer after a step sent at `at`, and the input problem to report (a broken gap is armed like "unknown").
export function armAfter(
  gap: EscalationGap,
  at: number,
): { readonly escalateAt: number | null; readonly problem: string | null } {
  const kind: unknown = gap?.kind;
  if (kind === 'none') return { escalateAt: null, problem: null };
  if (kind === 'gap' && gap.kind === 'gap' && isGapMs(gap.ms)) return { escalateAt: at + gap.ms, problem: null };
  return { escalateAt: at, problem: kind === 'unknown' ? null : 'escalation gap' };
}

export const scheduleEscalation = (i: Pick<Incident, 'id' | 'escalationLevel'>, at: number): TimerCommand => ({
  kind: 'schedule',
  incidentId: i.id,
  name: 'escalate',
  at,
  index: i.escalationLevel + 1,
});

// Plain code-unit comparison: stable and locale independent.
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
