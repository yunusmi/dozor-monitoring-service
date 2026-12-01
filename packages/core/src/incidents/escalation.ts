// CONTRACT WITH core/oncall. Domains do not import each other, so the mapping is fixed here and the caller joins the two.
//
// 1. This domain is the ONLY writer of the escalation state (escalated, escalation_level, escalate_at, last_notified_at).
//    core/oncall keeps none: from a policy snapshot and an index it gives the step (index, targets) and the gap after it.
// 2. `index` is oncall's PlanStep.index: 0-based and global over the whole plan, repeated cycles included. It is never
//    PlanStep.level, which is 1-based and starts again in every cycle: levels 1,2,1,2 are the indexes 0,1,2,3.
// 3. Index 0 is the notification of the opening or of the maintenance lift. Those decisions send it and arm escalate_at with
//    the gap after step 0. Incident.escalationLevel is the index of the last step sent, hence
//        sentCount = escalationLevel + 1 = the index to ask oncall for.
//    A caller that still builds oncall's EscalationState derives it on every call and never stores it: sentCount as above,
//    lastSentAt = the time of the opening, of the lift or of the last "escalated" event.
// 4. The due time is incidents.escalate_at and nothing else. oncall's own due time, "wait" and "cancelled" are not consulted:
//    windows, an ack and an absorbing root move or clear escalate_at in ways oncall does not see.
// 5. The gap may be 0 (no pause between cycles): escalate_at is then "now" and the next step is due at once. gapMs null means
//    the step is the last one of the plan.
// 6. The order is: load the incident; ask oncall for the step at escalationLevel + 1 (null when there is none); call
//    `escalate`; apply the result as one conditional UPDATE (see Expect) together with its events and timers and, ONLY for the
//    kind "changed", the outbox rows of step.targets. No other kind sends anything:
//      changed    the step is taken: send it;
//      rearm      a temporary refusal: patch and timers move the timer to rearmAt. Apply them;
//      stop       there is nothing left for the timer: patch and timers clear it. Apply them;
//      no_change  nothing to write, a running timer stays as it is;
//      error      wrong input or a corrupt row. Nothing is written, so the timer stays due; report it.
//    A conflict on the UPDATE means "reload and decide again", also for rearm and stop.
// 7. Timer and manual are separate triggers with separate rules. The timer needs a due escalate_at, never runs on an
//    acknowledged incident (BUSINESS_LOGIC 4: an ack cancels all timers) and waits while muted. Manual is a person's action:
//    no due time and no running timer needed, mutes and acks are ruled by their own parameters.
import { applied, transitionError } from './fsm.ts';
import type { Changed, TransitionFailed } from './fsm.ts';
import { isOnWindowEnd, isSuppressWhen, mutedUntil } from './maintenance.ts';
import type { MuteScope, OnWindowEnd } from './maintenance.ts';
import {
  expectOf,
  firstInvalid,
  isBool,
  isCount,
  isFiniteNumber,
  isId,
  isNullOr,
  isPositive,
  isValidIncident,
  oneOf,
  scheduleEscalation,
} from './types.ts';
import type { Expect, Incident, IncidentChange, IncidentPatch, TimerCommand } from './types.ts';

// Every field is an open decision; none has a default.
export interface EscalateParams {
  // Whether an open maintenance window mutes an incident that was opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
  readonly onWindowEnd: OnWindowEnd;
  // The timer of an incident whose check was deleted/disabled, or whose results are no_data because the agent is offline.
  readonly whileDeletedCheck: 'keep' | 'mute';
  readonly whileNoData: 'keep' | 'mute';
  // How soon to look again when the end of a mute is not known in advance (deleted check, no_data, a label not lifted yet).
  readonly recheckMs: number;
  // Q-40: a person escalates an incident that is already acknowledged. It never re-arms the timers the ack cancelled.
  readonly manualWhenAcknowledged: 'allow' | 'refuse';
  // A person escalates an incident that is muted by the maintenance label or by a window.
  readonly manualWhileMuted: 'allow' | 'refuse';
}

export interface EscalationStep {
  readonly index: number;
  // The wait after this step until the next one; null = this is the last step.
  readonly gapMs: number | null;
}

export type EscalationTrigger = { readonly kind: 'timer' } | { readonly kind: 'manual'; readonly actorId: string };

export interface EscalateInput {
  readonly at: number;
  readonly trigger: EscalationTrigger;
  // The step of the plan to take, normally escalationLevel + 1; null = the plan has no more steps.
  readonly step: EscalationStep | null;
  readonly mute: MuteScope;
  readonly checkDeleted: boolean;
  // The agent of the check is offline or its last round was blind.
  readonly checkNoData: boolean;
  readonly params: EscalateParams;
}

export type RearmReason = 'not_due' | 'label' | 'window' | 'deleted_check' | 'no_data';

export type EscalateNoChange =
  | 'resolved'
  | 'acknowledged'
  | 'already_applied'
  | 'grouped' // absorbed: the dependency incident escalates; leaving it arms the timer again
  | 'not_scheduled' // no timer is armed: a stale job, or a label whose lift will arm it
  | 'muted' // a refused manual escalation; a running timer is untouched
  | 'exhausted';

export type EscalateResult =
  | Changed
  | (IncidentChange & { readonly kind: 'rearm'; readonly reason: RearmReason; readonly rearmAt: number })
  | (IncidentChange & { readonly kind: 'stop'; readonly reason: 'exhausted' | 'label_kept' })
  | { readonly kind: 'no_change'; readonly incident: Incident; readonly reason: EscalateNoChange }
  | TransitionFailed;

function invalidField(incident: Incident, input: EscalateInput): string | null {
  const { params: p, step, trigger } = input;
  return firstInvalid([
    ['incident', isValidIncident(incident)],
    ['at', isFiniteNumber(input.at)],
    ['trigger.kind', oneOf(trigger.kind, 'timer', 'manual')],
    ['trigger.actorId', trigger.kind !== 'manual' || isId(trigger.actorId)],
    ['step.index', step === null || isCount(step?.index, 1)],
    ['step.gapMs', step === null || isNullOr(step?.gapMs, (v) => isFiniteNumber(v) && v >= 0)],
    ['mute.suppressWhen', isSuppressWhen(input.mute.suppressWhen)],
    ['checkDeleted', isBool(input.checkDeleted)],
    ['checkNoData', isBool(input.checkNoData)],
    ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
    ['params.onWindowEnd', isOnWindowEnd(p.onWindowEnd)],
    ['params.whileDeletedCheck', oneOf(p.whileDeletedCheck, 'keep', 'mute')],
    ['params.whileNoData', oneOf(p.whileNoData, 'keep', 'mute')],
    ['params.recheckMs', isPositive(p.recheckMs)],
    ['params.manualWhenAcknowledged', oneOf(p.manualWhenAcknowledged, 'allow', 'refuse')],
    ['params.manualWhileMuted', oneOf(p.manualWhileMuted, 'allow', 'refuse')],
  ]);
}

const expectation = (i: Incident): Expect =>
  expectOf(i, 'status', 'escalationLevel', 'escalateAt', 'maintenance', 'groupedInto', 'lastNotifiedAt');

// Cancels the running timer and, unless `escalateAt` is null, arms it again for the step after `level`.
function timersFor(id: string, level: number, escalateAt: number | null): TimerCommand[] {
  const cancel: TimerCommand = { kind: 'cancel', incidentId: id, name: 'escalate' };
  return escalateAt === null ? [cancel] : [cancel, scheduleEscalation({ id, escalationLevel: level }, escalateAt)];
}

function moveTimer(incident: Incident, escalateAt: number | null): IncidentChange {
  const patch: IncidentPatch = { escalateAt };
  return {
    incidentId: incident.id,
    incident: { ...incident, ...patch },
    patch,
    expect: expectation(incident),
    events: [],
    timers: timersFor(incident.id, incident.escalationLevel, escalateAt),
  };
}

// The flag, the index and the notification time are set in this decision, i.e. before anything is sent (BUSINESS_LOGIC 4),
// so a repeat notification does not go out at the same moment.
function take(incident: Incident, input: EscalateInput, step: EscalationStep): Changed {
  const { at, trigger } = input;
  // An acknowledged, absorbed or labelled incident has no running timer: its ack, its root or its lift is in charge.
  const arms = incident.status === 'triggered' && incident.groupedInto === null && !incident.maintenance;
  const escalateAt = arms && step.gapMs !== null ? at + step.gapMs : null;
  return applied(
    incident,
    { escalated: true, escalationLevel: step.index, escalateAt, lastNotifiedAt: at },
    expectation(incident),
    [
      {
        type: 'escalated',
        at,
        actorId: trigger.kind === 'manual' ? trigger.actorId : null,
        data: { index: step.index, trigger: trigger.kind },
      },
      { type: 'notified', at, actorId: null, data: { reason: 'escalation', index: step.index } },
    ],
    timersFor(incident.id, step.index, escalateAt),
    true,
  );
}

export function escalate(incident: Incident, input: EscalateInput): EscalateResult {
  const field = invalidField(incident, input);
  if (field !== null) return transitionError('invalid_input', 'escalate', incident.status, field);
  const { step, trigger } = input;
  if (incident.status === 'resolved') {
    if (trigger.kind === 'manual') return transitionError('illegal_transition', 'escalate', incident.status);
    return unchanged(incident, 'resolved');
  }
  if (step !== null && step.index <= incident.escalationLevel) return unchanged(incident, 'already_applied');
  if (step !== null && step.index > incident.escalationLevel + 1) {
    return transitionError('index_mismatch', 'escalate', incident.status, 'step.index');
  }
  return trigger.kind === 'manual' ? byPerson(incident, input) : byTimer(incident, input);
}

const unchanged = (incident: Incident, reason: EscalateNoChange): EscalateResult => ({ kind: 'no_change', incident, reason });

function byPerson(incident: Incident, input: EscalateInput): EscalateResult {
  const { params, step } = input;
  if (incident.status === 'acknowledged' && params.manualWhenAcknowledged === 'refuse') return unchanged(incident, 'acknowledged');
  const inWindow = params.muteExistingDuringWindow && mutedUntil(input.mute, input.at) !== null;
  if ((incident.maintenance || inWindow) && params.manualWhileMuted === 'refuse') return unchanged(incident, 'muted');
  return step === null ? unchanged(incident, 'exhausted') : take(incident, input, step);
}

function byTimer(incident: Incident, input: EscalateInput): EscalateResult {
  const { at, params, step } = input;
  if (incident.status === 'acknowledged') return unchanged(incident, 'acknowledged');
  if (incident.groupedInto !== null) return unchanged(incident, 'grouped');
  if (incident.escalateAt === null) return unchanged(incident, 'not_scheduled');
  const rearm = (reason: RearmReason, rearmAt: number): EscalateResult => ({
    kind: 'rearm',
    reason,
    rearmAt,
    ...moveTimer(incident, rearmAt),
  });
  if (at < incident.escalateAt) return rearm('not_due', incident.escalateAt);
  if (step === null) return { kind: 'stop', reason: 'exhausted', ...moveTimer(incident, null) };
  const windowEnd = mutedUntil(input.mute, at);
  if (incident.maintenance) {
    if (windowEnd !== null) return rearm('label', windowEnd);
    if (params.onWindowEnd === 'keep_muted') return { kind: 'stop', reason: 'label_kept', ...moveTimer(incident, null) };
    return rearm('label', at + params.recheckMs);
  }
  if (windowEnd !== null && params.muteExistingDuringWindow) return rearm('window', windowEnd);
  if (input.checkDeleted && params.whileDeletedCheck === 'mute') return rearm('deleted_check', at + params.recheckMs);
  if (input.checkNoData && params.whileNoData === 'mute') return rearm('no_data', at + params.recheckMs);
  return take(incident, input, step);
}
