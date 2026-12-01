import { isSuppressWhen, mutedUntil } from './maintenance.ts';
import type { MuteScope } from './maintenance.ts';
import { expectOf, firstInvalid, isBool, isFiniteNumber, isPositive, isValidIncident, oneOf } from './types.ts';
import type { Incident, IncidentChange, Severity } from './types.ts';

// Every field is an open decision; none has a default.
export interface RepeatParams {
  // Given by the caller (BUSINESS_LOGIC: warning 15 min, critical 5 min).
  readonly cooldownMs: Readonly<Record<Severity, number>>;
  readonly repeatWhenAcknowledged: boolean;
  // Whether an open maintenance window mutes repeats of an incident opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
  // Repeats for an incident whose check was deleted/disabled (it waits for the janitor).
  readonly repeatsForDeletedCheck: 'keep' | 'mute';
  // Repeats while the check's agent is offline and its results are no_data.
  readonly repeatsWhileNoData: 'keep' | 'mute';
}

export interface RepeatInput {
  readonly at: number;
  readonly mute: MuteScope;
  readonly checkDeleted: boolean;
  // The agent of the check is offline or its last round was blind.
  readonly checkNoData: boolean;
  readonly params: RepeatParams;
}

export type RepeatSkip =
  'resolved' | 'maintenance' | 'grouped' | 'window' | 'acknowledged' | 'deleted_check' | 'no_data' | 'cooldown';

export type RepeatDecision =
  | { readonly status: 'notify'; readonly change: IncidentChange }
  // nextAt: when a refusal ends by itself (cooldown, window), otherwise null. A repeat has no timer of its own: ask again on
  // the next failing round or tick, a refusal consumes nothing.
  | { readonly status: 'skip'; readonly reason: RepeatSkip; readonly nextAt: number | null }
  | { readonly status: 'invalid'; readonly field: string };

// Repeat notification by cooldown, counted from last_notified_at. started_at is never touched. Invalid input sends nothing.
export function decideRepeatNotification(incident: Incident, input: RepeatInput): RepeatDecision {
  const { at, params: p } = input;
  const field = firstInvalid([
    ['incident', isValidIncident(incident)],
    ['at', isFiniteNumber(at)],
    ['mute.suppressWhen', isSuppressWhen(input.mute.suppressWhen)],
    ['checkDeleted', isBool(input.checkDeleted)],
    ['checkNoData', isBool(input.checkNoData)],
    ['params.cooldownMs.warning', isPositive(p.cooldownMs.warning)],
    ['params.cooldownMs.critical', isPositive(p.cooldownMs.critical)],
    ['params.repeatWhenAcknowledged', isBool(p.repeatWhenAcknowledged)],
    ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
    ['params.repeatsForDeletedCheck', oneOf(p.repeatsForDeletedCheck, 'keep', 'mute')],
    ['params.repeatsWhileNoData', oneOf(p.repeatsWhileNoData, 'keep', 'mute')],
  ]);
  if (field !== null) return { status: 'invalid', field };
  const skip = (reason: RepeatSkip, nextAt: number | null = null): RepeatDecision => ({ status: 'skip', reason, nextAt });
  if (incident.status === 'resolved') return skip('resolved');
  if (incident.maintenance) return skip('maintenance');
  if (incident.groupedInto !== null) return skip('grouped');
  const windowEnd = p.muteExistingDuringWindow ? mutedUntil(input.mute, at) : null;
  if (windowEnd !== null) return skip('window', windowEnd);
  if (incident.status === 'acknowledged' && !p.repeatWhenAcknowledged) return skip('acknowledged');
  if (input.checkDeleted && p.repeatsForDeletedCheck === 'mute') return skip('deleted_check');
  if (input.checkNoData && p.repeatsWhileNoData === 'mute') return skip('no_data');
  if (incident.lastNotifiedAt !== null) {
    const nextAt = incident.lastNotifiedAt + p.cooldownMs[incident.severity];
    if (at < nextAt) return skip('cooldown', nextAt);
  }
  return {
    status: 'notify',
    change: {
      incidentId: incident.id,
      incident: { ...incident, lastNotifiedAt: at },
      patch: { lastNotifiedAt: at },
      expect: expectOf(incident, 'status', 'severity', 'maintenance', 'groupedInto', 'lastNotifiedAt'),
      events: [{ type: 'notified', at, actorId: null, data: { reason: 'repeat' } }],
      timers: [],
    },
  };
}
