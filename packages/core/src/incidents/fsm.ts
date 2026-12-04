import { brokenColumn, expectOf, firstInvalid, isFiniteNumber, isId, isNullOr, oneOf } from './types.ts';
import type {
  Expect,
  Incident,
  IncidentChange,
  IncidentEventDraft,
  IncidentPatch,
  IncidentStatus,
  TimerCommand,
} from './types.ts';

export type TransitionAction = 'ack' | 'resolve' | 'escalate' | 'lift';

export interface TransitionError {
  readonly code: 'illegal_transition' | 'invalid_input' | 'index_mismatch';
  readonly action: TransitionAction;
  readonly from: IncidentStatus;
  // The offending input of "invalid_input".
  readonly field: string | null;
}

export interface TransitionFailed {
  readonly kind: 'error';
  readonly error: TransitionError;
}

export type NoChangeReason =
  | 'already_applied' // a repeat / redelivery
  | 'not_muted'
  | 'still_in_window'
  | 'not_failing'
  | 'policy_keep_muted';

export interface Changed extends IncidentChange {
  readonly kind: 'changed';
  // Whether a notification must go out because of this transition.
  readonly notify: boolean;
}

export type TransitionResult =
  Changed | { readonly kind: 'no_change'; readonly incident: Incident; readonly reason: NoChangeReason } | TransitionFailed;

export const transitionError = (
  code: TransitionError['code'],
  action: TransitionAction,
  from: IncidentStatus,
  field: string | null = null,
): TransitionFailed => ({ kind: 'error', error: { code, action, from, field } });

export function applied(
  incident: Incident,
  patch: IncidentPatch,
  expect: Expect,
  events: readonly IncidentEventDraft[],
  timers: readonly TimerCommand[],
  notify: boolean,
): Changed {
  return { kind: 'changed', incidentId: incident.id, incident: { ...incident, ...patch }, patch, expect, events, timers, notify };
}

// Clocks of two hosts may disagree; a duration is never negative.
const elapsed = (from: number, to: number): number | null => (isFiniteNumber(from) ? Math.max(0, to - from) : null);

// triggered -> acknowledged. A repeat is "no change"; acking a resolved incident is illegal.
// Status and the cancellation of all timers are one decision, so they are applied in one transaction. It depends on the
// status alone: a concurrent repeat, raise or escalation never makes an ack fail.
export function acknowledge(incident: Incident, input: { at: number; actorId: string }): TransitionResult {
  const field =
    brokenColumn(incident) ??
    firstInvalid([
      ['at', isFiniteNumber(input.at)],
      ['actorId', isId(input.actorId)],
    ]);
  if (field !== null) return transitionError('invalid_input', 'ack', incident.status, field);
  if (incident.status === 'acknowledged') return { kind: 'no_change', incident, reason: 'already_applied' };
  if (incident.status === 'resolved') return transitionError('illegal_transition', 'ack', incident.status);
  return applied(
    incident,
    { status: 'acknowledged', ackedAt: input.at, ackedBy: input.actorId, escalateAt: null },
    expectOf(incident, 'status'),
    [{ type: 'acked', at: input.at, actorId: input.actorId, data: { mttaMs: elapsed(incident.startedAt, input.at) } }],
    [{ kind: 'cancel_all', incidentId: incident.id }],
    false,
  );
}

// `environment_archived`: the environment of the incident was archived (Q-65 (4)); the person who archived it is the actor.
export type ResolveReason = 'auto' | 'manual' | 'orphaned' | 'environment_archived';

// MTTA of an incident resolved straight from "triggered" is not specified: leave acked_at empty,
// or treat the resolution as the acknowledgement.
export type AckOnResolve = 'leave_null' | 'set_resolved_at';

export const isAckOnResolve = (v: unknown): boolean => oneOf(v, 'leave_null', 'set_resolved_at');

export interface ResolveInput {
  readonly at: number;
  // Required for "manual".
  readonly actorId: string | null;
  readonly reason: ResolveReason;
  readonly ackOnResolve: AckOnResolve;
  // The round clock at that moment: the deciding round, or RoundCursor.lastRoundAt of the check for a manual or orphan
  // closure. null when there is none (agent incidents, a check that never ran).
  readonly roundAt: number | null;
}

// triggered|acknowledged -> resolved. Resolving a resolved incident is "no change". It depends on the status alone.
export function resolve(incident: Incident, input: ResolveInput): TransitionResult {
  const field =
    brokenColumn(incident) ??
    firstInvalid([
      ['at', isFiniteNumber(input.at)],
      ['reason', oneOf(input.reason, 'auto', 'manual', 'orphaned', 'environment_archived')],
      ['actorId', isId(input.actorId) || (input.actorId === null && input.reason !== 'manual')],
      ['ackOnResolve', isAckOnResolve(input.ackOnResolve)],
      ['roundAt', isNullOr(input.roundAt, isFiniteNumber)],
    ]);
  if (field !== null) return transitionError('invalid_input', 'resolve', incident.status, field);
  if (incident.status === 'resolved') return { kind: 'no_change', incident, reason: 'already_applied' };
  const patch: IncidentPatch = { status: 'resolved', resolvedAt: input.at, escalateAt: null, closedRoundAt: input.roundAt };
  if (incident.status === 'triggered' && input.ackOnResolve === 'set_resolved_at') patch.ackedAt = input.at;
  return applied(
    incident,
    patch,
    expectOf(incident, 'status'),
    [
      {
        type: 'resolved',
        at: input.at,
        actorId: input.actorId,
        data: { reason: input.reason, mttrMs: elapsed(incident.startedAt, input.at) },
      },
    ],
    [{ kind: 'cancel_all', incidentId: incident.id }],
    false,
  );
}
