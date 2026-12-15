// What a decision sends: one outbox row per "notified" event of every change, by the reason of that event (core escalation.ts,
// contract item 3), and one recovery row per closure that wants one. A group outcome has two changes (the root and the own incident):
// each sends by its own events, so the `notify` flag of the outcome is never what decides who gets a message.
// notificationsOf, the audiences and the stamp rules are the ONE copy of @dozor/database/incidents (T-240), shared with apps/api; the
// payload is the type of the schema the notifier reads (@dozor/contracts/incidents IncidentNotifySchema), so writers and the reader
// cannot drift apart.
import type { Closure, Severity } from '@dozor/core/incidents';
import type { NotifyPayload } from '@dozor/database/incidents';

export {
  AUDIENCE,
  droppedStamp,
  type EventAudience as Audience,
  type Notified,
  notificationsOf,
  type NotifyPayload,
  type NotifyStamp,
} from '@dozor/database/incidents';

/** The recovery message of a closure, or nothing (a manual or orphaned closing, or a maintenance record under Q-31). */
export function recoveryOf(closure: Closure, envId: string, severity: Severity): NotifyPayload | null {
  if (!closure.notifyRecovery) return null;
  return { v: 1, source: 'incident', incidentId: closure.incidentId, envId, severity, reason: 'recovery', audience: 'recovery' };
}
