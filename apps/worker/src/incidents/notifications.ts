// What a decision sends: one outbox row per "notified" event of every change, by the reason of that event (core escalation.ts,
// contract item 3), and one recovery row per closure that wants one. A group outcome has two changes (the root and the own incident):
// each sends by its own events, so the `notify` flag of the outcome is never what decides who gets a message.
import type { Closure, IncidentEventDraft, Severity } from '@dozor/core/incidents';
import { type IncidentNotify, isDecisionAt, isPlanBase } from '../notifier/core/payload.ts';

/**
 * Who a message goes to; the notifier (T-052) resolves the people and channels.
 *  - `step0`: the audience of an opening notification of the incident (oncall step index 0 through the routing). Opening, the end of the
 *    maintenance label and a `first_notice` (step 0 of an incident never told) all go here, never to the targets of a later step and
 *    never along the repeat routes.
 *  - `repeat`: the repeat routes of the incident.
 *  - `escalation`: the targets of the step `index` (written by the escalation timer, T-051).
 *  - `incident`: the current audience of the incident (a severity raise, the one wake of a critical check in a quiet incident, Q-28).
 *  - `recovery`: the recovery routes.
 */
export type Audience = 'step0' | 'repeat' | 'escalation' | 'incident' | 'recovery';

/** The audience of every reason this module writes (exported for the test that every one of them passes the schema of the notifier). */
export const AUDIENCE: Readonly<Record<string, Audience>> = {
  opened: 'step0',
  maintenance_ended: 'step0',
  first_notice: 'step0',
  repeat: 'repeat',
  escalation: 'escalation',
  severity_raised: 'incident',
  critical_in_quiet_root: 'incident',
};

/**
 * The payload of an outbox row of kind `notify`: keys only, never names, addresses or texts of a result. It is the type of the schema
 * the notifier reads (notifier/core/payload.ts), so the writers and the reader cannot drift apart. The audience `admins` is written
 * by the escalation timer only (escalation/store.ts), never by this module.
 */
export type NotifyPayload = IncidentNotify;

export interface Notified {
  readonly incidentId: string;
  readonly envId: string;
  readonly severity: Severity;
  readonly events: readonly IncidentEventDraft[];
  /**
   * T-212: a writer that gives the plan base of the incident at the decision (core Incident.planBase) has its messages stamped with
   * `planBase`; with `at` also with the decision instant (the instant of the "notified" event), which only a writer whose event times
   * are on the database clock may ask for. Without `at` the fan-out falls back to the row's created_at (written in the decision
   * transaction). A writer that gives no stamp (incidents/engine.ts until T-279) writes the payload as before and the fan-out falls
   * back to created_at and the stored plan base. A value outside the schema's bounds is left out, so a stamped row is always readable,
   * and reported (notificationsOf): a defect of the writer, not silently a message on the fallback clock.
   */
  readonly stamp?: { readonly planBase: number; readonly at?: true };
}

/** What notificationsOf reports for a stamp value it left out of the payload (T-306); the value is a number, never personal data. */
export const droppedStamp = (field: 'planBase' | 'at', value: number): string => `dropped ${field}=${String(value)}`;

/**
 * The messages of one change. A reason this code does not know is sent to the current audience of the incident and reported through
 * `unknownReason`; so is a stamp value outside the schema's bounds that is left out (`droppedStamp`: the plan base once per change, the
 * decision instant once per message), because every writer already logs what this callback reports as a warning.
 */
export function notificationsOf(change: Notified, unknownReason: (reason: string) => void = () => undefined): NotifyPayload[] {
  const out: NotifyPayload[] = [];
  let planBaseReported = false;
  for (const event of change.events) {
    if (event.type !== 'notified') continue;
    const reason = typeof event.data['reason'] === 'string' ? event.data['reason'] : 'unknown';
    const known = AUDIENCE[reason];
    if (known === undefined) unknownReason(reason);
    if (change.stamp !== undefined && !isPlanBase(change.stamp.planBase) && !planBaseReported) {
      planBaseReported = true;
      unknownReason(droppedStamp('planBase', change.stamp.planBase));
    }
    if (change.stamp?.at === true && !isDecisionAt(event.at)) unknownReason(droppedStamp('at', event.at));
    const index = event.data['index'];
    out.push({
      v: 1,
      source: 'incident',
      incidentId: change.incidentId,
      envId: change.envId,
      severity: change.severity,
      reason,
      audience: known ?? 'incident',
      ...(known === 'escalation' && typeof index === 'number' ? { index } : {}),
      // A recovery message is not stamped (recoveryOf): it follows the routes, and the fan-out falls back to the row's created_at.
      ...(change.stamp !== undefined && isPlanBase(change.stamp.planBase) ? { planBase: change.stamp.planBase } : {}),
      ...(change.stamp?.at === true && isDecisionAt(event.at) ? { at: event.at } : {}),
    });
  }
  return out;
}

/** The recovery message of a closure, or nothing (a manual or orphaned closing, or a maintenance record under Q-31). */
export function recoveryOf(closure: Closure, envId: string, severity: Severity): NotifyPayload | null {
  if (!closure.notifyRecovery) return null;
  return { v: 1, source: 'incident', incidentId: closure.incidentId, envId, severity, reason: 'recovery', audience: 'recovery' };
}
