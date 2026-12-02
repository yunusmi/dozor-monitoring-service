import { applied, transitionError } from './fsm.ts';
import type { Changed, TransitionResult } from './fsm.ts';
import {
  expectOf,
  firstInvalid,
  isBool,
  isFiniteNumber,
  armAfter,
  brokenColumn,
  oneOf,
  scheduleEscalation,
  SPEAKING,
} from './types.ts';
import type { EscalationGap, Incident, IncidentEventDraft, IncidentPatch, TimerCommand } from './types.ts';

export interface MaintenanceWindow {
  readonly startsAt: number;
  readonly endsAt: number;
  readonly serviceIds: readonly string[];
  readonly suppressAlerts: boolean;
}

// A group of services (an agent serves several) is suppressed when all of them, or any of them, are in a window.
export type SuppressWhen = 'all_services' | 'any_service';

export const isSuppressWhen = (v: unknown): boolean => oneOf(v, 'all_services', 'any_service');

// What can mute an incident: the windows and the services they are matched against (the root service of a check incident,
// the services of an agent incident).
export interface MuteScope {
  readonly windows: readonly MaintenanceWindow[];
  readonly serviceIds: readonly string[];
  readonly suppressWhen: SuppressWhen;
}

// A window with broken bounds suppresses nothing: a bad row must wake somebody, not silence everybody.
const covers = (w: MaintenanceWindow, at: number): boolean =>
  w.suppressAlerts === true && isFiniteNumber(w.startsAt) && isFiniteNumber(w.endsAt) && w.startsAt <= at && at < w.endsAt;

// Occurrences of repeating windows are expanded by the caller.
export function isSuppressedByMaintenance(windows: readonly MaintenanceWindow[], serviceId: string, at: number): boolean {
  return windows.some((w) => covers(w, at) && w.serviceIds.includes(serviceId));
}

export function isSuppressedForServices(scope: MuteScope, at: number): boolean {
  if (scope.serviceIds.length === 0) return false;
  const test = (s: string): boolean => isSuppressedByMaintenance(scope.windows, s, at);
  return scope.suppressWhen === 'all_services' ? scope.serviceIds.every(test) : scope.serviceIds.some(test);
}

// The first instant after `at` at which the scope is not suppressed (adjacent and overlapping windows are followed);
// null when it is not suppressed at `at`.
export function mutedUntil(scope: MuteScope, at: number): number | null {
  let t = at;
  while (isSuppressedForServices(scope, t)) {
    // At least one window covers t, and t moves past its end: the loop ends after at most windows.length steps.
    t = scope.windows.reduce((end, w) => (covers(w, t) ? Math.min(end, w.endsAt) : end), Number.POSITIVE_INFINITY);
  }
  return t > at ? t : null;
}

// Q-29: what happens to an incident opened inside a window when the window is over and it still fails.
export type OnWindowEnd = 'lift_and_notify' | 'keep_muted';

export const isOnWindowEnd = (v: unknown): boolean => oneOf(v, 'lift_and_notify', 'keep_muted');

export interface LiftParams {
  readonly onWindowEnd: OnWindowEnd;
}

// Call on every failing round (verdict "fail") or offline tick of an incident that carries the maintenance label; a refusal
// consumes nothing. Lifts the label, notifies and arms the escalation, unless somebody acknowledged the incident or a
// dependency incident speaks for it. `escalation` is the wait after step 0 (the notification of the lift); a broken one is
// armed like "unknown" (types.ts). An absorbed incident gets its timer too: it only waits while it is absorbed.
export function decideMaintenanceLift(input: {
  at: number;
  incident: Incident;
  stillFailing: boolean;
  mute: MuteScope;
  escalation: EscalationGap;
  params: LiftParams;
}): LiftResult {
  const { at, incident, params, mute } = input;
  const field = firstInvalid([
    ['incident', brokenColumn(incident, ...SPEAKING) === null],
    ['at', isFiniteNumber(at)],
    ['stillFailing', isBool(input.stillFailing)],
    ['mute.suppressWhen', isSuppressWhen(mute.suppressWhen)],
    ['params.onWindowEnd', isOnWindowEnd(params.onWindowEnd)],
  ]);
  if (field !== null) return transitionError('invalid_input', 'lift', incident.status, field);
  if (!incident.maintenance || incident.status === 'resolved') return { kind: 'no_change', incident, reason: 'not_muted' };
  if (isSuppressedForServices(mute, at)) return { kind: 'no_change', incident, reason: 'still_in_window' };
  if (!input.stillFailing) return { kind: 'no_change', incident, reason: 'not_failing' };
  if (params.onWindowEnd === 'keep_muted') return { kind: 'no_change', incident, reason: 'policy_keep_muted' };
  const patch: IncidentPatch = { maintenance: false };
  const events: IncidentEventDraft[] = [{ type: 'note', at, actorId: null, data: { kind: 'maintenance_lifted' } }];
  const timers: TimerCommand[] = [];
  // Step 0. An absorbed incident is not told now: its step 0 goes out when it is released (escalation.ts, item 10).
  const notify = incident.status === 'triggered' && incident.groupedInto === null;
  if (notify) {
    patch.lastNotifiedAt = at;
    patch.lastStepAt = at;
    events.push({ type: 'notified', at, actorId: null, data: { reason: 'maintenance_ended' } });
  }
  const armed = armAfter(input.escalation, at);
  if (incident.status === 'triggered' && armed.escalateAt !== null) {
    patch.escalateAt = armed.escalateAt;
    patch.escalationWaits = null;
    timers.push(scheduleEscalation(incident, armed.escalateAt));
  }
  const expect = expectOf(
    incident,
    'status',
    'escalationLevel',
    'escalateAt',
    'escalationWaits',
    'lastStepAt',
    'maintenance',
    'groupedInto',
    'lastNotifiedAt',
  );
  const warnings = armed.problem === null ? [] : [armed.problem];
  return { ...applied(incident, patch, expect, events, timers, notify), warnings };
}

export type LiftResult =
  (Changed & { readonly warnings: readonly string[] }) | Exclude<TransitionResult, { readonly kind: 'changed' }>;
