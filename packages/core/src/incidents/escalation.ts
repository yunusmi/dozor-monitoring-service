// CONTRACT WITH core/oncall. Domains do not import each other, so the mapping is fixed here and the caller joins the two.
//
// 1. This domain is the ONLY writer of the escalation state (escalated, escalation_level, escalate_at, escalation_waits,
//    last_step_at, last_notified_at). core/oncall keeps none: from a policy snapshot and an index it gives the step (index,
//    targets), the wait before it (after the previous step) and the wait after it. Its own state machine (nextStep,
//    EscalationState, and its text on what the caller writes) is for display and simulation only and is never written.
// 2. `index` is oncall's PlanStep.index: 0-based and global over the whole plan, repeated cycles included. It is never
//    PlanStep.level, which is 1-based and starts again in every cycle: levels 1,2,1,2 are the indexes 0,1,2,3.
// 3. Index 0 is the notification of the opening or of the maintenance lift. Those decisions send it and arm escalate_at with
//    the wait after step 0 (EscalationGap). Incident.escalationLevel is the index of the last step sent, hence
//        sentCount = escalationLevel + 1 = the index to ask oncall for.
//    Step 0 has ONE audience wherever it is sent: the opening, the lift, and a "first_notice" (an incident lifted while it
//    was absorbed, told when it is released - by the timer, a repeat or a round). It goes to exactly the people and
//    channels an opening notification of this incident goes to (oncall step index 0 through the routing), never to the
//    targets of the step passed to `escalate` and never along the repeat routes. A decision marks it by the reason of its
//    "notified" event: "opened", "maintenance_ended" or "first_notice"; the timer result also by `sends` (item 8).
// 4. The timer wakes at incidents.escalate_at; the step is due at last_step_at + the wait before it (EscalationStep.afterMs).
//    oncall's due times are not consulted.
// 5. A wait may be 0 (no pause between cycles): escalate_at is then "now" and the next step is due at once. gapMs null means
//    the step is the last one of the plan.
// 6. The lookup. `step` is null ONLY when the index lies past the end of a sound plan. A policy that cannot be loaded, is
//    invalid, or is stale for the incident is never null: the lookup throws a typed error, the caller writes nothing and the
//    timer stays due. At an opening, a lift or an agent incident the same lookup failure is passed as EscalationGap
//    "unknown": the incident opens (or is lifted) anyway and its timer is armed for "now", so the timer path asks again; once
//    the lookup works it waits until last_step_at + afterMs (item 4), so level 2 is never paged together with level 1. A
//    broken gap is armed the same way and reported as a warning by the decision that read it.
//    Q-56 = A: the policy is copied into the incident at its opening (oncall snapshotPolicy), so an edit of the live policy
//    never reaches an open incident; the caller looks the step up in that copy (oncall lookupStep).
//    EVERY lookup passes Incident.planBase (oncall requires it; a missing one is never taken for 0), so the index asked for
//    is escalationLevel + 1 and the position in the plan is index - planBase.
//    A manual restart of a finished plan: a manual trigger finds the plan ended (the lookup gives null). The caller then asks
//    again with lookupStep(snapshot, escalationLevel + 1, { planBase: escalationLevel + 1 }) and passes that step with
//    `restart: true`. The decision writes planBase = escalationLevel + 1 in the same update as the step (Expect holds
//    planBase, so a competing restart is a conflict). The timer never restarts a plan: it stops at its end.
//    The restart is refused ('not_finished') while a timer runs (escalateAt set) or when step.afterMs is not 0. The limit: an
//    acknowledged incident, or one stopped as label_kept, also has escalateAt null, so for those the caller's null lookup is
//    the only evidence that the plan ended.
//    Deploy order: the column of Incident.planBase (T-023: escalation_plan_base int NOT NULL DEFAULT 0) must exist before a
//    worker running this code does.
// 7. Who fires timers: a sweep over `escalate_at <= now` (oldest first, in batches) is the only thing that must run; queued
//    jobs (TimerCommand) are an optimisation. A job consumed by an error or a crash is fired again by the sweep, so "the timer
//    stays due" holds.
// 8. The order is: load the incident (and the incident it is absorbed into, if any); ask oncall for the step at
//    escalationLevel + 1; call `escalate`; apply the result as one conditional UPDATE (see Expect) together with its events
//    and timers and, ONLY for the kind "changed", the outbox rows that `sends` names. No other kind sends anything:
//      changed    sends "step": the step is taken, send step.targets;
//                 sends "first_notice": step 0 of an incident never told, send it exactly as an opening notification
//                 (item 3) - NOT step.targets; `step` is then the next step or null, and is not sent now;
//      rearm      a temporary refusal: patch and timers move the timer to rearmAt. Apply them;
//      stop       there is nothing left for the timer: patch and timers clear it. Apply them;
//      no_change  nothing to write;
//      error      wrong input or a broken row. Nothing is written, the timer stays due (and is swept again); report it.
//    A conflict on the UPDATE means "reload and decide again", also for rearm and stop.
// 9. Timer and manual are separate triggers with separate rules. The timer needs a due escalate_at, never runs on an
//    acknowledged incident (BUSINESS_LOGIC 4: an ack cancels all timers) and waits while muted. Manual is a person's action:
//    no due time and no running timer needed, mutes and acks are ruled by their own parameters.
// 10. An absorbed incident (Q-31 group_first_absorb_own) keeps its timer; while the dependency incident carries the alarm
//    the timer only waits (rearm "grouped", at most recheckMs). When it does not carry it any more the step is taken and the
//    incident is released in the same update. A root whose own timer only waits (escalation_waits set: a window, the label,
//    a deleted check or missing data muted by a parameter) carries nobody's alarm. A root records that it waits only when its
//    own timer next comes due, so a fresh mute of the root shows after at most recheckMs (or its next step, at most one day)
//    - until then its absorbed incidents stay silent. A root row that cannot be read (a broken or unknown column, e.g. a wait
//    reason written by a newer worker) carries nobody's alarm either and is reported as a warning. Every release - by a
//    round, a repeat or the timer - clears escalation_waits of the released incident. An incident lifted while it was
//    absorbed has never been notified: on release its step 0 goes out first ("first_notice", also when the plan has no
//    step 1), then the plan goes on from step 1. Whichever releases it first sends it - the timer, a failing round, or a
//    repeat (which needs no round, e.g. for a deleted check whose repeats are kept); the next step then waits its gap from
//    that send (last_step_at). Whichever path sends it, it goes to the audience of step 0 (item 3).
// 11. A repeat (notify.ts) and a step can fall on the same instant. The step sets last_notified_at first, so a repeat decided
//    after it waits a cooldown; a repeat decided first does not stop the step. Then both go out, the repeat along the routes
//    of the incident and the step to its level - by design, they reach different people. A repeat that sends
//    "first_notice" (RepeatDecision.sends) is no repeat: it is step 0 and goes to the audience of item 3, not along the
//    repeat routes.
// 12. A round that finds the own incident row broken (a column it reads) is "invalid": nothing of that incident moves (no
//    update, repeat or escalation from the round) until the row is repaired, closing and a manual resolve still work. The
//    caller (T-050) must page a person on "invalid", not only log it.
import { applied, transitionError } from './fsm.ts';
import type { Changed, TransitionFailed } from './fsm.ts';
import { carriesFor } from './grouping.ts';
import { isOnWindowEnd, isSuppressWhen, mutedUntil } from './maintenance.ts';
import type { MuteScope, OnWindowEnd } from './maintenance.ts';
import {
  brokenColumn,
  expectOf,
  firstInvalid,
  isBool,
  isCount,
  isFiniteNumber,
  isGapMs,
  isId,
  isNullOr,
  isPositive,
  MAX_CLOCK_SKEW_MS,
  MAX_ESCALATION_WAIT_MS,
  oneOf,
  scheduleEscalation,
  SPEAKING,
} from './types.ts';
import type {
  EscalationWait,
  Expect,
  Incident,
  IncidentChange,
  IncidentEventDraft,
  IncidentPatch,
  TimerCommand,
} from './types.ts';

// Every field is an open decision; none has a default.
export interface EscalateParams {
  // Whether an open maintenance window mutes an incident that was opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
  readonly onWindowEnd: OnWindowEnd;
  // The timer of an incident whose check was deleted/disabled, or whose results are no_data because the agent is offline.
  readonly whileDeletedCheck: 'keep' | 'mute';
  readonly whileNoData: 'keep' | 'mute';
  // How soon a waiting timer looks again: a mute whose end is not known in advance (deleted check, no_data, a label not
  // lifted yet), an absorbed incident, and also a window, which may be shortened or deleted. At most MAX_ESCALATION_WAIT_MS.
  readonly recheckMs: number;
  // Q-40: a person escalates an incident that is already acknowledged. It never re-arms the timers the ack cancelled.
  readonly manualWhenAcknowledged: 'allow' | 'refuse';
  // A person escalates an incident that is muted by the maintenance label or by a window.
  readonly manualWhileMuted: 'allow' | 'refuse';
}

export interface EscalationStep {
  readonly index: number;
  // The wait before this step, i.e. after step index - 1 (for index 1: after the opening notification). The step is due at
  // Incident.lastStepAt + afterMs, also when the timer fired earlier (an "unknown" policy at the opening arms it for now).
  readonly afterMs: number;
  // The wait after this step until the next one; null = this is the last step.
  readonly gapMs: number | null;
}

export type EscalationTrigger = { readonly kind: 'timer' } | { readonly kind: 'manual'; readonly actorId: string };

export interface EscalateInput {
  readonly at: number;
  readonly trigger: EscalationTrigger;
  // The step of the plan to take, normally escalationLevel + 1; null = the index is past the end of the plan (item 6).
  readonly step: EscalationStep | null;
  // Manual only: `step` was looked up after the plan ended, with planBase = escalationLevel + 1 (item 6). The decision then
  // also writes planBase. Absent = false.
  readonly restart?: boolean;
  readonly mute: MuteScope;
  // The incident that groupedInto points to, as loaded; null when it is not absorbed or that row does not exist.
  readonly root: Incident | null;
  readonly checkDeleted: boolean;
  // The agent of the check is offline or its last round was blind.
  readonly checkNoData: boolean;
  readonly params: EscalateParams;
}

export type RearmReason = 'not_due' | 'label' | 'window' | 'deleted_check' | 'no_data' | 'grouped';

export type EscalateNoChange =
  | 'resolved'
  | 'acknowledged'
  | 'already_applied'
  | 'not_scheduled' // no timer is armed: a stale job, or a label whose lift will arm it
  | 'not_finished' // a restart while a timer runs or at a step that is not the first of a plan
  | 'muted' // a refused manual escalation; a running timer is untouched
  | 'exhausted';

// What a "changed" result sends (item 8): the step passed in, or step 0 of an incident never told (item 3).
export type EscalationSends = 'step' | 'first_notice';

type Decided =
  | (Changed & { readonly sends: EscalationSends })
  | (IncidentChange & { readonly kind: 'rearm'; readonly reason: RearmReason; readonly rearmAt: number })
  | (IncidentChange & { readonly kind: 'stop'; readonly reason: 'exhausted' | 'label_kept' })
  | { readonly kind: 'no_change'; readonly incident: Incident; readonly reason: EscalateNoChange };

// `warnings`: input that was broken and worked around (a root row that cannot be read); to be reported.
export type EscalateResult = (Decided & { readonly warnings: readonly string[] }) | TransitionFailed;

function invalidField(incident: Incident, input: EscalateInput): string | null {
  const { params: p, step, trigger } = input;
  return (
    brokenColumn(incident, ...SPEAKING) ??
    firstInvalid([
      ['at', isFiniteNumber(input.at)],
      ['trigger.kind', oneOf(trigger.kind, 'timer', 'manual')],
      ['trigger.actorId', trigger.kind !== 'manual' || isId(trigger.actorId)],
      ['restart', input.restart === undefined || (isBool(input.restart) && (!input.restart || trigger.kind === 'manual'))],
      ['step.index', step === null || isCount(step?.index, 1)],
      ['step.gapMs', step === null || isNullOr(step?.gapMs, isGapMs)],
      ['step.afterMs', step === null || isGapMs(step?.afterMs)],
      ['mute.suppressWhen', isSuppressWhen(input.mute.suppressWhen)],
      ['checkDeleted', isBool(input.checkDeleted)],
      ['checkNoData', isBool(input.checkNoData)],
      ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
      ['params.onWindowEnd', isOnWindowEnd(p.onWindowEnd)],
      ['params.whileDeletedCheck', oneOf(p.whileDeletedCheck, 'keep', 'mute')],
      ['params.whileNoData', oneOf(p.whileNoData, 'keep', 'mute')],
      ['params.recheckMs', isPositive(p.recheckMs) && p.recheckMs <= MAX_ESCALATION_WAIT_MS],
      ['params.manualWhenAcknowledged', oneOf(p.manualWhenAcknowledged, 'allow', 'refuse')],
      ['params.manualWhileMuted', oneOf(p.manualWhileMuted, 'allow', 'refuse')],
    ])
  );
}

const expectation = (i: Incident): Expect =>
  expectOf(
    i,
    'status',
    'escalationLevel',
    'planBase',
    'escalateAt',
    'escalationWaits',
    'lastStepAt',
    'maintenance',
    'groupedInto',
    'lastNotifiedAt',
  );

// Cancels the running timer and, unless `escalateAt` is null, arms it again for the step after `level`.
function timersFor(id: string, level: number, escalateAt: number | null): TimerCommand[] {
  const cancel: TimerCommand = { kind: 'cancel', incidentId: id, name: 'escalate' };
  return escalateAt === null ? [cancel] : [cancel, scheduleEscalation({ id, escalationLevel: level }, escalateAt)];
}

// `waits`: why the timer only waits now (written to escalationWaits, see grouping.ts carriesFor); undefined leaves it.
function moveTimer(incident: Incident, escalateAt: number | null, waits?: EscalationWait | null): IncidentChange {
  const patch: IncidentPatch = { escalateAt };
  if (waits !== undefined) patch.escalationWaits = waits;
  return {
    incidentId: incident.id,
    incident: { ...incident, ...patch },
    patch,
    expect: expectation(incident),
    events: [],
    timers: timersFor(incident.id, incident.escalationLevel, escalateAt),
  };
}

// The flag, the index and the notification time are set in this decision, i.e. before anything is sent (BUSINESS_LOGIC 4).
function take(incident: Incident, input: EscalateInput, step: EscalationStep, release: boolean, restart = false): Decided {
  const { at, trigger } = input;
  // An acknowledged or labelled incident has no running timer: its ack or its lift is in charge.
  const arms = incident.status === 'triggered' && !incident.maintenance;
  const escalateAt = arms && step.gapMs !== null ? at + step.gapMs : null;
  const patch: IncidentPatch = {
    escalated: true,
    escalationLevel: step.index,
    escalateAt,
    escalationWaits: null,
    lastNotifiedAt: at,
    lastStepAt: at,
  };
  if (restart) patch.planBase = step.index;
  const events: IncidentEventDraft[] = [];
  if (release) {
    patch.groupedInto = null;
    events.push({ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: incident.groupedInto } });
  }
  events.push(
    {
      type: 'escalated',
      at,
      actorId: trigger.kind === 'manual' ? trigger.actorId : null,
      data: restart ? { index: step.index, trigger: trigger.kind, restart: true } : { index: step.index, trigger: trigger.kind },
    },
    { type: 'notified', at, actorId: null, data: { reason: 'escalation', index: step.index } },
  );
  const timers = timersFor(incident.id, step.index, escalateAt);
  return { ...applied(incident, patch, expectation(incident), events, timers, true), sends: 'step' };
}

export function escalate(incident: Incident, given: EscalateInput): EscalateResult {
  const field = invalidField(incident, given);
  if (field !== null) return transitionError('invalid_input', 'escalate', incident.status, field);
  // A root row that cannot be read (a broken column, or a value written by a newer worker) carries nobody's alarm; it must
  // not block the timer of the incident absorbed into it.
  const rootBroken = given.root === null ? null : brokenColumn(given.root, ...SPEAKING);
  const input = rootBroken === null ? given : { ...given, root: null };
  const warnings = rootBroken === null ? [] : [`root ${rootBroken}`];
  const { step, trigger } = input;
  if (incident.status === 'resolved') {
    if (trigger.kind === 'manual') return transitionError('illegal_transition', 'escalate', incident.status);
    return { ...unchanged(incident, 'resolved'), warnings };
  }
  if (step !== null && step.index <= incident.escalationLevel) return { ...unchanged(incident, 'already_applied'), warnings };
  if (step !== null && step.index > incident.escalationLevel + 1) {
    return transitionError('index_mismatch', 'escalate', incident.status, 'step.index');
  }
  return { ...(trigger.kind === 'manual' ? byPerson(incident, input) : byTimer(incident, input)), warnings };
}

const unchanged = (incident: Incident, reason: EscalateNoChange): Decided => ({ kind: 'no_change', incident, reason });

// The incident it is absorbed into still pages somebody and will page further (grouping.ts).
const absorbed = (incident: Incident, input: EscalateInput): boolean =>
  incident.groupedInto !== null && input.root?.id === incident.groupedInto && carriesFor(input.root, incident, false);

function byPerson(incident: Incident, input: EscalateInput): Decided {
  const { params, step } = input;
  if (incident.status === 'acknowledged' && params.manualWhenAcknowledged === 'refuse')
    return unchanged(incident, 'acknowledged');
  const inWindow = params.muteExistingDuringWindow && mutedUntil(input.mute, input.at) !== null;
  if ((incident.maintenance || inWindow) && params.manualWhileMuted === 'refuse') return unchanged(incident, 'muted');
  if (step === null) return unchanged(incident, 'exhausted');
  // A restart is only for a finished plan: no timer runs and the step starts a plan (position 0 has no wait before it).
  if (input.restart === true && (incident.escalateAt !== null || step.afterMs !== 0)) return unchanged(incident, 'not_finished');
  return take(incident, input, step, false, input.restart === true);
}

function byTimer(incident: Incident, input: EscalateInput): Decided {
  const { at, params, step } = input;
  if (incident.status === 'acknowledged') return unchanged(incident, 'acknowledged');
  if (incident.escalateAt === null) return unchanged(incident, 'not_scheduled');
  const rearm = (reason: RearmReason, rearmAt: number): Decided => ({
    kind: 'rearm',
    reason,
    rearmAt,
    ...moveTimer(incident, rearmAt, reason === 'not_due' ? undefined : reason),
  });
  // The last step may lie ahead of this worker's clock by as much as clocks disagree, like every other instant; further
  // ahead it is broken and is not trusted.
  const lastStepAt = incident.lastStepAt !== null && incident.lastStepAt <= at + MAX_CLOCK_SKEW_MS ? incident.lastStepAt : null;
  // Nothing in this domain arms a timer further away than the longest wait after the later of now and the last step; such a
  // value is broken and is due now.
  const broken = incident.escalateAt > Math.max(at, lastStepAt ?? at) + MAX_ESCALATION_WAIT_MS + MAX_CLOCK_SKEW_MS;
  if (at < incident.escalateAt && !broken) return rearm('not_due', incident.escalateAt);
  // Nobody was ever told about this incident (lifted while it was absorbed): its step 0 is owed, also by a plan without a
  // step 1.
  const stepZeroOwed = incident.lastStepAt === null && incident.lastNotifiedAt === null;
  if (step === null && !stepZeroOwed) return { kind: 'stop', reason: 'exhausted', ...moveTimer(incident, null, null) };
  // The real due time of the step: its wait after the step really sent before it. A timer armed for "now" because the policy
  // was unknown waits here for the rest of that wait instead of paging the next level at once.
  const due = lastStepAt === null || step === null ? at : lastStepAt + step.afterMs;
  if (at < due) return rearm('not_due', due);
  // A window may be shortened or deleted: never sleep past the next look.
  const recheck = at + params.recheckMs;
  const windowEnd = mutedUntil(input.mute, at);
  const untilWindowEnds = (end: number): number => Math.min(end, recheck);
  if (incident.maintenance) {
    if (windowEnd !== null) return rearm('label', untilWindowEnds(windowEnd));
    if (params.onWindowEnd === 'keep_muted') {
      return { kind: 'stop', reason: 'label_kept', ...moveTimer(incident, null, null) };
    }
    return rearm('label', recheck);
  }
  if (windowEnd !== null && params.muteExistingDuringWindow) return rearm('window', untilWindowEnds(windowEnd));
  if (absorbed(incident, input)) return rearm('grouped', recheck);
  if (input.checkDeleted && params.whileDeletedCheck === 'mute') return rearm('deleted_check', recheck);
  if (input.checkNoData && params.whileNoData === 'mute') return rearm('no_data', recheck);
  const release = incident.groupedInto !== null;
  if (stepZeroOwed || step === null) return firstNotice(incident, input, step, release);
  return take(incident, input, step, release);
}

// Step 0 of an incident whose lift happened while it was absorbed. The level stays 0, the timer waits the wait after step 0
// (step 1's afterMs); without a step 1 nothing is armed.
// It sends step 0 to the audience of item 3, never `step.targets`: `step` only gives the wait before step 1.
function firstNotice(incident: Incident, input: EscalateInput, step: EscalationStep | null, release: boolean): Decided {
  const { at } = input;
  const escalateAt = step === null ? null : at + step.afterMs;
  const patch: IncidentPatch = { escalateAt, escalationWaits: null, lastNotifiedAt: at, lastStepAt: at };
  const events: IncidentEventDraft[] = [];
  if (release) {
    patch.groupedInto = null;
    events.push({ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: incident.groupedInto } });
  }
  events.push({ type: 'notified', at, actorId: null, data: { reason: 'first_notice' } });
  const timers = timersFor(incident.id, incident.escalationLevel, escalateAt);
  return { ...applied(incident, patch, expectation(incident), events, timers, true), sends: 'first_notice' };
}
