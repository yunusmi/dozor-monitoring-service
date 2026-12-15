// What a decision about an incident sends: one outbox row of kind `notify` per "notified" event, by the reason of that event (core
// escalation.ts), with the payload the worker's notifier reads (@dozor/contracts/incidents IncidentNotifySchema). ONE copy for every
// writer (apps/worker engine, escalation timer, agent offline sweep; apps/api manual open, escalate, release; T-240). Pure.
import { type IncidentNotify, isDecisionAt, isPlanBase } from '@dozor/contracts/incidents';
import type { IncidentEventDraft, Severity } from '@dozor/core/incidents';
import type { Statement } from './rows.ts';

/**
 * The audiences a "notified" event is sent to (the notifier resolves the people and channels):
 *  - `step0`: the opening audience of the incident (oncall step index 0 through the routing). Opening, the end of the maintenance label
 *    and a `first_notice` (step 0 of an incident never told) all go here, never to the targets of a later step nor the repeat routes.
 *  - `repeat`: the repeat routes of the incident.
 *  - `escalation`: the targets of the step `index` (written by the escalation timer and a person's escalation).
 *  - `incident`: the current audience of the incident (a severity raise, the one wake of a critical check in a quiet incident, Q-28).
 *  - `recovery`: the recovery routes (apps/worker recoveryOf; no "notified" event).
 * `admins` (the schema's sixth audience) is written by the escalation timer only, never through this module.
 */
export type EventAudience = 'step0' | 'repeat' | 'escalation' | 'incident' | 'recovery';

/** The audience of every reason a "notified" event may carry. */
export const AUDIENCE: Readonly<Record<string, EventAudience>> = {
  opened: 'step0',
  maintenance_ended: 'step0',
  first_notice: 'step0',
  repeat: 'repeat',
  escalation: 'escalation',
  severity_raised: 'incident',
  critical_in_quiet_root: 'incident',
};

/** The payload of an outbox row of kind `notify`: keys only, never names, addresses or texts. It is the type of the notifier's schema. */
export type NotifyPayload = IncidentNotify;

/**
 * T-212/T-299: a writer that gives the plan base of the incident after the decision (core Incident.planBase) has the messages whose
 * step index comes from the payload stamped with it; with `at` every message is also stamped with the decision instant (the instant of
 * its "notified" event), which only a writer whose event times are on the database clock may ask for. Without a stamp the fan-out
 * falls back to the row's created_at and the stored plan base.
 */
export interface NotifyStamp {
  readonly planBase: number;
  readonly at?: true;
}

export interface Notified {
  readonly incidentId: string;
  readonly envId: string;
  readonly severity: Severity;
  readonly events: readonly IncidentEventDraft[];
  readonly stamp?: NotifyStamp;
}

/** What notificationsOf reports for a stamp value it left out of the payload (T-306); a number, never personal data. */
export const droppedStamp = (field: 'planBase' | 'at', value: number): string => `dropped ${field}=${String(value)}`;

/**
 * The messages of one change: one per "notified" event. A reason this code does not know goes to the current audience and is reported
 * through `unknownReason`. With a stamp, `at` goes on every message and `planBase` only where the fan-out takes the step index from the
 * payload (step0, an escalation with its index; apps/worker notifier/core/fanout.ts; DECISIONS 2026-12-10, T-299): every other audience
 * follows the stored level and base. A stamp value outside the schema's bounds is left out, so the row stays readable, and reported
 * through `unknownReason` (`droppedStamp`: the plan base once per change and only where it would have been written, the decision
 * instant once per message), because every writer logs what this callback reports as a warning.
 */
export function notificationsOf(change: Notified, unknownReason: (reason: string) => void = () => undefined): NotifyPayload[] {
  const out: NotifyPayload[] = [];
  const { stamp } = change;
  let planBaseReported = false;
  for (const event of change.events) {
    if (event.type !== 'notified') continue;
    const reason = typeof event.data['reason'] === 'string' ? event.data['reason'] : 'unknown';
    const known = AUDIENCE[reason];
    if (known === undefined) unknownReason(reason);
    const index = event.data['index'];
    const indexed = known === 'escalation' && typeof index === 'number';
    const wantsBase = stamp !== undefined && (known === 'step0' || indexed);
    if (wantsBase && !isPlanBase(stamp.planBase) && !planBaseReported) {
      planBaseReported = true;
      unknownReason(droppedStamp('planBase', stamp.planBase));
    }
    if (stamp?.at === true && !isDecisionAt(event.at)) unknownReason(droppedStamp('at', event.at));
    out.push({
      v: 1,
      source: 'incident',
      incidentId: change.incidentId,
      envId: change.envId,
      severity: change.severity,
      reason,
      audience: known ?? 'incident',
      ...(indexed ? { index } : {}),
      ...(stamp?.at === true && isDecisionAt(event.at) ? { at: event.at } : {}),
      ...(wantsBase && isPlanBase(stamp.planBase) ? { planBase: stamp.planBase } : {}),
    });
  }
  return out;
}

/** The INSERT of one incident message. */
export const NOTIFY_OUTBOX_SQL = "INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)";

/**
 * One incident message as it is written: the statement and the payload as JSON. It does NOT check the payload: a writer that checks it
 * against the notifier's schema does so before (apps/api incidents/rows.ts outboxStatement).
 */
export function notifyOutboxStatement(orgId: string, payload: NotifyPayload): Statement {
  return { sql: NOTIFY_OUTBOX_SQL, values: [orgId, JSON.stringify(payload)] };
}
