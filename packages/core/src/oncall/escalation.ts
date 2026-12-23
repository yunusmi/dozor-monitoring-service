import {
  MAX_ADMINS,
  MAX_DELAY_MIN,
  MAX_LEVELS,
  MAX_MEMBERS,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPEAT_TIMES,
  MAX_SNAPSHOT_ID_LENGTH,
  MAX_SNAPSHOT_JSON_BYTES,
  MAX_SNOOZE_MIN,
  MAX_TARGETS_PER_LEVEL,
  MIN_DELAY_MIN,
  assertInstant,
  ignoredEntries,
  isId,
  isInstant,
  isLayerKind,
  isSeverity,
  list,
} from './config.ts';
import { OnCallError } from './errors.ts';
import { onCallLookup, pagesAllowed } from './schedule.ts';
import type { OnCall } from './schedule.ts';
import { MINUTE, isIntIn } from './time.ts';
import type { ZoneCache } from './time.ts';
import type { LayerKind, NobodyReason, Schedule, Severity } from './types.ts';

export type Target =
  | { readonly type: 'schedule'; readonly scheduleId: string; readonly layer: LayerKind }
  | { readonly type: 'user'; readonly userId: string }
  | { readonly type: 'channel'; readonly channelId: string };

/**
 * `delayMin` is how long to wait at this level for an ack before the next level, counted from the moment this level
 * was actually sent (BUSINESS_LOGIC: escalate_at = now + delay of the current level). The last level of a policy
 * needs no delay (R2 and prototype 2 store 0): its value is ignored, the explicit repeat pause applies instead.
 */
export interface PolicyLevel {
  readonly delayMin: number;
  readonly targets: readonly Target[];
}

export interface Policy {
  readonly id: string;
  /**
   * Bumped on every edit. An incident keeps working with the policy it started with (snapshot rule);
   * what `nextStep` does with a policy of another version is `StepOptions.onPolicyChange`.
   */
  readonly version: number;
  /** How many times the whole cycle repeats after the first pass. */
  readonly repeatTimes: number;
  readonly levels: readonly PolicyLevel[];
}

export interface PlanOptions {
  /**
   * Pause between the last level of a cycle and the first level of the next (Q-19: set per policy). Whole minutes,
   * 0..MAX_REPEAT_PAUSE_MIN. Required: a new policy gets DEFAULT_REPEAT_PAUSE_MIN where it is stored, the engine never fills it in.
   */
  readonly repeatPauseMin: number;
}

export interface StepOptions extends PlanOptions {
  /**
   * The policy given is not the one the incident started with (it was edited, or the binding changed). No default:
   *  - 'report': the caller keeps snapshots; the answer is `stale_policy` and nothing is sent until it brings the snapshot.
   *  - 'restart': the caller has only the live policy; the plan starts again from its first level, at once. The escalation
   *    never stops because of an edit. Step indexes and sentCount go on growing, so the compare-and-set stays valid.
   *    A plan that has ended stays ended: the answer is `done`.
   *  - 'restart_finished': the same, and a plan that has ended starts again too. Only for an explicit request of a person.
   */
  readonly onPolicyChange: 'report' | 'restart' | 'restart_finished';
}

function checkPause(o: PlanOptions): void {
  if (!isIntIn(o.repeatPauseMin, 0, MAX_REPEAT_PAUSE_MIN)) throw new OnCallError('bad_option', 'repeatPauseMin');
}

function checkStepOptions(o: StepOptions): void {
  checkPause(o);
  if (o.onPolicyChange !== 'report' && o.onPolicyChange !== 'restart' && o.onPolicyChange !== 'restart_finished') throw new OnCallError('bad_option', 'onPolicyChange');
}

/** True when the policy can be planned: bounded whole numbers everywhere. Validation gives the reasons. */
export function isPlannable(p: Policy): boolean {
  const levels = list(p.levels);
  const n = levels.length;
  if (n < 1 || n > MAX_LEVELS) return false;
  if (!isId(p.id) || !isIntIn(p.version, 1, Number.MAX_SAFE_INTEGER) || !isIntIn(p.repeatTimes, 0, MAX_REPEAT_TIMES)) return false;
  return levels.every((lv, i) => Array.isArray(lv?.targets) && lv.targets.length <= MAX_TARGETS_PER_LEVEL && isIntIn(lv.delayMin, i === n - 1 ? 0 : MIN_DELAY_MIN, MAX_DELAY_MIN));
}

function totalSteps(p: Policy): number {
  return p.levels.length * (p.repeatTimes + 1);
}

/** Time between sending position `pos` of the plan and the due time of the next one. */
function gapAfter(p: Policy, pos: number, o: PlanOptions): number {
  const level = pos % p.levels.length;
  return (level < p.levels.length - 1 ? (p.levels[level]?.delayMin ?? 0) : o.repeatPauseMin) * MINUTE;
}

export interface PlanStep {
  /** 0-based, global for the incident: a restart of the plan goes on counting. */
  readonly index: number;
  /** 0 for the first pass, 1.. for repeats. */
  readonly cycle: number;
  /** 1-based level number inside the cycle. */
  readonly level: number;
  readonly at: number;
  readonly targets: readonly Target[];
}

/** Step of the plan that began at global index `base`, at position `pos` inside it. */
function stepAt(p: Policy, base: number, pos: number, at: number): PlanStep {
  const n = p.levels.length;
  return { index: base + pos, cycle: Math.floor(pos / n), level: (pos % n) + 1, at, targets: p.levels[pos % n]?.targets ?? [] };
}

function stepsFrom(p: Policy, base: number, pos: number, at: number, o: PlanOptions): PlanStep[] {
  const out: PlanStep[] = [];
  let due = at;
  for (let i = pos; i < totalSteps(p); i++) {
    out.push(stepAt(p, base, i, due));
    due += gapAfter(p, i, o);
  }
  return out;
}

/**
 * The nominal schedule if every step is sent exactly on time: (at, level, targets) in time order.
 * It is for display and simulation; the real due time of a step comes from the actual send of the previous one.
 */
export function buildPlan(policy: Policy, startedAt: number, options: PlanOptions): PlanStep[] {
  checkPause(options);
  assertInstant(startedAt, 'startedAt');
  return isPlannable(policy) ? stepsFrom(policy, 0, 0, startedAt, options) : [];
}

export interface EscalationState {
  readonly policyId: string;
  readonly policyVersion: number;
  readonly startedAt: number;
  /** Steps already sent, over all plans of the incident. */
  readonly sentCount: number;
  /** Global index of the first step of the current plan: 0, or the sentCount at which a changed policy restarted it. */
  readonly planBase: number;
  /** The last step of the plan has been sent. Stored, because after an edit the policy no longer tells. */
  readonly finished: boolean;
  /** When the last step was actually sent; null before the first one. */
  readonly lastSentAt: number | null;
  readonly acked: boolean;
  readonly ackedAt?: number;
  /** A resolved incident escalates no further. */
  readonly resolved: boolean;
  readonly resolvedAt?: number;
  /** Mirrors incidents.escalated: true from the moment the second step is about to be sent. */
  readonly escalated: boolean;
  /** userId -> instant until which the snooze lasts. */
  readonly snoozedUntil: Readonly<Record<string, number>>;
}

export function startEscalation(policy: Policy, startedAt: number): EscalationState {
  assertInstant(startedAt, 'startedAt');
  return { policyId: policy.id, policyVersion: policy.version, startedAt, sentCount: 0, planBase: 0, finished: false, lastSentAt: null, acked: false, resolved: false, escalated: false, snoozedUntil: {} };
}

/**
 * A person asks to run the copied plan again after it ended (Q-56 A: the copy is the incident's own, edits never reach it).
 * The plan starts at the next global index and its first level is due at once; indexes and sentCount go on growing, so the
 * compare-and-set stays valid. Only a finished plan restarts; a resolved incident does not. Ack is kept as it is: whether a
 * person may escalate an acknowledged incident is the manual trigger's own rule (core/incidents), not this state's.
 * The caller stores `planBase` and passes it to `lookupStep`.
 * Limit: it cannot tell a torn `finished` flag from a real end (a flag set early looks the same as a finished plan). That is
 * checked against the copy by `nextStep` (`invalid_state`); a caller that restarts should look the state up with it first.
 */
export function restartPlan(state: EscalationState): EscalationState {
  const problem = stateProblem(state);
  if (problem) throw new OnCallError('bad_state', problem);
  if (state.resolved) throw new OnCallError('bad_state', 'resolved');
  if (!state.finished) throw new OnCallError('bad_state', 'finished');
  return { ...state, planBase: state.sentCount, finished: false };
}

/** Ack on any level cancels everything that is still to come; repeated acks change nothing. */
export function acknowledge(state: EscalationState, now: number): EscalationState {
  assertInstant(now, 'now');
  return state.acked ? state : { ...state, acked: true, ackedAt: now };
}

/** The incident is resolved: no further step is sent. */
export function markResolved(state: EscalationState, now: number): EscalationState {
  assertInstant(now, 'now');
  return state.resolved ? state : { ...state, resolved: true, resolvedAt: now };
}

/** The first field of a stored state that is malformed or contradicts the others; null for a sane state. */
export function stateProblem(state: EscalationState): string | null {
  if (!isInstant(state.startedAt)) return 'startedAt';
  if (!isIntIn(state.sentCount, 0, Number.MAX_SAFE_INTEGER - 1)) return 'sentCount';
  if (!isIntIn(state.planBase, 0, state.sentCount)) return 'planBase';
  // Without the time of the last send there is no due time: guessing startedAt would fire every level in one burst.
  if (state.sentCount === 0 ? state.lastSentAt !== null : !isInstant(state.lastSentAt)) return 'lastSentAt';
  if (typeof state.acked !== 'boolean') return 'acked';
  if (typeof state.resolved !== 'boolean') return 'resolved';
  if (typeof state.escalated !== 'boolean') return 'escalated';
  if (typeof state.finished !== 'boolean' || (state.finished && state.sentCount === 0)) return 'finished';
  return null;
}

function isStale(policy: Policy, state: EscalationState): boolean {
  return policy.id !== state.policyId || policy.version !== state.policyVersion;
}

/**
 * The state says the plan has ended while the very policy it runs has steps left: a contradiction (a torn write, a hand edit),
 * not an end. Reported as `finished`, never as a silent done. A changed policy cannot be compared, so it is not judged.
 */
function endedWithStepsLeft(policy: Policy, state: EscalationState): boolean {
  return state.finished && !isStale(policy, state) && isPlannable(policy) && state.sentCount - state.planBase < totalSteps(policy);
}

/** Nothing is left to send, whatever the policy says now; only an explicit restart of a changed policy goes on. */
function hasEnded(policy: Policy, state: EscalationState, o: StepOptions): boolean {
  return state.finished && !(o.onPolicyChange === 'restart_finished' && isStale(policy, state));
}

interface Position {
  /** Global index of the first step of the plan in force. */
  readonly base: number;
  /** Position inside that plan of the step to send next. */
  readonly pos: number;
  readonly due: number;
}

/** Where a sane state stands in the plan. A changed policy starts a new plan whose first step is due at once. */
function positionOf(policy: Policy, state: EscalationState, o: PlanOptions): Position {
  const last = state.lastSentAt ?? state.startedAt;
  if (isStale(policy, state)) return { base: state.sentCount, pos: 0, due: last };
  const pos = state.sentCount - state.planBase;
  return { base: state.planBase, pos, due: pos === 0 ? last : last + gapAfter(policy, pos - 1, o) };
}

/**
 * Steps still to be sent, with nominal times chained from the real last send; empty after ack or resolve.
 * Throws on a malformed state, and on a policy of another version under 'report'.
 */
export function pendingSteps(policy: Policy, state: EscalationState, options: StepOptions): PlanStep[] {
  checkStepOptions(options);
  const problem = stateProblem(state);
  if (problem) throw new OnCallError('bad_state', problem);
  if (!state.acked && !state.resolved && endedWithStepsLeft(policy, state)) throw new OnCallError('bad_state', 'finished');
  if (state.acked || state.resolved || hasEnded(policy, state, options) || !isPlannable(policy)) return [];
  if (isStale(policy, state) && options.onPolicyChange === 'report') throw new OnCallError('stale_policy', 'policy');
  const { base, pos, due } = positionOf(policy, state, options);
  return stepsFrom(policy, base, pos, due, options);
}

/**
 * What the caller must write for a step, as one atomic compare-and-set (the lock/CAS contract):
 *
 *   UPDATE incident SET sent_count = set.sentCount, last_sent_at = set.lastSentAt, escalated = set.escalated,
 *                       escalate_at = set.escalateAt, policy_id / policy_version / plan_base / finished = set.*
 *   WHERE id = ? AND sent_count = expect.sentCount AND acked_at IS NULL AND status <> 'resolved'
 *
 * in the same transaction as the outbox rows of the step. Zero rows updated means another worker already sent this
 * step, or an ack/resolve won the race: drop the decision and send nothing. Only after the commit may the
 * notifications leave. The escalated flag is stored with the step, never after it.
 */
export interface StepPatch {
  readonly expect: { readonly sentCount: number; readonly acked: false; readonly resolved: false };
  readonly set: {
    readonly sentCount: number;
    readonly lastSentAt: number;
    readonly escalated: boolean;
    /** Null after the last step: the caller no longer asks for a next one. */
    readonly escalateAt: number | null;
    readonly policyId: string;
    readonly policyVersion: number;
    readonly planBase: number;
    readonly finished: boolean;
  };
}

/** In-memory reference of the compare-and-set above: the new state, or null when the expectations no longer hold. */
export function applyStepPatch(state: EscalationState, patch: StepPatch): EscalationState | null {
  if (state.sentCount !== patch.expect.sentCount || state.acked || state.resolved) return null;
  const { sentCount, lastSentAt, escalated, policyId, policyVersion, planBase, finished } = patch.set;
  return { ...state, sentCount, lastSentAt, escalated, policyId, policyVersion, planBase, finished };
}

export type NextStep =
  | { readonly kind: 'cancelled'; readonly reason: 'acked' | 'resolved' }
  | { readonly kind: 'done' }
  | { readonly kind: 'wait'; readonly at: number }
  | { readonly kind: 'stale_policy'; readonly expectedVersion: number; readonly actualVersion: number }
  | { readonly kind: 'invalid_policy' }
  /** The stored state is malformed or contradictory (`field`): report it, nothing can be planned from it. */
  | { readonly kind: 'invalid_state'; readonly field: string }
  | { readonly kind: 'send'; readonly step: PlanStep; readonly patch: StepPatch; readonly state: EscalationState };

/**
 * What to do now. One step per call, computed by arithmetic (the plan is never built here).
 * The due time of a step is the actual send time of the previous one plus that level's delay, so after an outage
 * the levels do not fire in one burst: the first overdue step is sent now and the next waits its full delay.
 */
export function nextStep(policy: Policy, state: EscalationState, now: number, options: StepOptions): NextStep {
  checkStepOptions(options);
  assertInstant(now, 'now');
  const field = stateProblem(state);
  if (field) return { kind: 'invalid_state', field };
  if (state.resolved) return { kind: 'cancelled', reason: 'resolved' };
  if (state.acked) return { kind: 'cancelled', reason: 'acked' };
  if (endedWithStepsLeft(policy, state)) return { kind: 'invalid_state', field: 'finished' };
  if (hasEnded(policy, state, options)) return { kind: 'done' };
  if (isStale(policy, state) && options.onPolicyChange === 'report') return { kind: 'stale_policy', expectedVersion: state.policyVersion, actualVersion: policy.version };
  if (!isPlannable(policy)) return { kind: 'invalid_policy' };
  const { base, pos, due } = positionOf(policy, state, options);
  if (pos >= totalSteps(policy)) return { kind: 'done' };
  if (now < due) return { kind: 'wait', at: due };
  const hasNext = pos + 1 < totalSteps(policy);
  const moved = {
    sentCount: state.sentCount + 1,
    lastSentAt: now,
    escalated: state.escalated || state.sentCount > 0,
    policyId: policy.id,
    policyVersion: policy.version,
    planBase: base,
    finished: !hasNext,
  };
  return {
    kind: 'send',
    step: stepAt(policy, base, pos, due),
    patch: {
      expect: { sentCount: state.sentCount, acked: false, resolved: false },
      set: { ...moved, escalateAt: hasNext ? now + gapAfter(policy, pos, options) : null },
    },
    state: { ...state, ...moved },
  };
}

/** What snooze mutes (Q-40). BUSINESS_LOGIC only says "repeats", so the owner picks the meaning. */
export type SnoozeMutes = 'nothing_in_escalation' | 'repeat_cycles' | 'all_steps_after_first';

/**
 * Snooze mutes one person for `minutes` (a whole number, 1..MAX_SNOOZE_MIN); a shorter snooze never shortens a longer one.
 * It never touches the plan.
 */
export function snooze(state: EscalationState, userId: string, now: number, minutes: number): EscalationState {
  assertInstant(now, 'now');
  if (!isIntIn(minutes, 1, MAX_SNOOZE_MIN)) throw new OnCallError('bad_duration', 'minutes');
  const until = now + minutes * MINUTE;
  const current = snoozeOf(state, userId);
  return current !== null && current >= until ? state : { ...state, snoozedUntil: { ...state.snoozedUntil, [userId]: until } };
}

/** A malformed stored value is no snooze: the person is paged. */
function snoozeOf(state: EscalationState, userId: string): number | null {
  const until = Object.hasOwn(state.snoozedUntil, userId) ? state.snoozedUntil[userId] : undefined;
  return isInstant(until) ? until : null;
}

export function isSnoozed(state: EscalationState, userId: string, now: number): boolean {
  assertInstant(now, 'now');
  const until = snoozeOf(state, userId);
  return until !== null && now < until;
}

/** True when the person's snooze silences this step for them. The step itself is still sent (to everyone else). */
export function isMutedBySnooze(state: EscalationState, userId: string, step: Pick<PlanStep, 'index' | 'cycle'>, now: number, mutes: SnoozeMutes): boolean {
  if (mutes !== 'nothing_in_escalation' && mutes !== 'repeat_cycles' && mutes !== 'all_steps_after_first') throw new OnCallError('bad_option', 'mutes');
  if (!isSnoozed(state, userId, now)) return false;
  if (mutes === 'nothing_in_escalation') return false;
  return mutes === 'repeat_cycles' ? step.cycle > 0 : step.index > 0;
}

/** Who a person was paged instead of, when nobody was on call at `via` (Q-40): the members of the schedule or the company admins. */
export interface Fallback {
  readonly to: 'members' | 'admins';
  /** Why nobody was on call there (an unknown schedule has no members, so only the admins are paged for it). */
  readonly reason: NobodyReason | 'unknown_schedule';
}

export type Recipient =
  | {
      readonly type: 'user';
      readonly userId: string;
      readonly via: { readonly scheduleId: string; readonly layer: LayerKind } | null;
      readonly muted: boolean;
      /** Present only when the person is paged because nobody was on call at `via`; a direct route to the same person drops it. */
      readonly fallback?: Fallback;
    }
  | { readonly type: 'channel'; readonly channelId: string }
  /** scheduleId and layer are null when the reason is not about a schedule (no targets, a malformed target). */
  | {
      readonly type: 'nobody';
      readonly scheduleId: string | null;
      readonly layer: LayerKind | null;
      readonly reason: NobodyReason | 'unknown_schedule' | 'invalid_target' | 'no_targets';
    };

export type ResolveWarning =
  /** Both layers are targets of this very level and give one person. Across levels: see `PolicyWarning`. */
  | { readonly code: 'primary_equals_reserve'; readonly scheduleId: string; readonly userId: string }
  /** Malformed overrides, vacations or restrictions of the schedule were skipped. */
  | { readonly code: 'ignored_entries'; readonly scheduleId: string; readonly paths: readonly string[] }
  /** 'notify_members' reached the limit on the number of people. */
  | { readonly code: 'members_truncated'; readonly scheduleId: string }
  /** 'notify_admins' got more than MAX_ADMINS admins; the first ones are paged. */
  | { readonly code: 'admins_truncated' };

export interface ResolveContext {
  readonly schedules: Readonly<Record<string, Schedule>>;
  readonly severity: Severity;
  /**
   * When a schedule target resolves to nobody: skip it (an explicit nobody entry), page every member of the schedule, or
   * page the company admins (Q-40, owner 2026-12-03: "when nobody is on call the alert goes to the company admins").
   * A fallback that has nobody to page leaves the explicit nobody entry as well.
   */
  readonly onNobody: 'skip' | 'notify_members' | 'notify_admins';
  /** User ids of the company admins, for 'notify_admins' (required there, ignored otherwise). Invalid ids are skipped. */
  readonly admins?: readonly string[];
}

function checkContext(ctx: ResolveContext): void {
  if (ctx.onNobody !== 'skip' && ctx.onNobody !== 'notify_members' && ctx.onNobody !== 'notify_admins') throw new OnCallError('bad_option', 'onNobody');
  if (!isSeverity(ctx.severity)) throw new OnCallError('bad_option', 'severity');
  if (ctx.onNobody === 'notify_admins' && !Array.isArray(ctx.admins)) throw new OnCallError('bad_option', 'admins');
}

/** The admins to page: distinct valid ids in their order, at most `max`; the work is bounded whatever the length of the input. */
function firstAdmins(admins: readonly string[] | undefined, max: number): { readonly ids: readonly string[]; readonly truncated: boolean } {
  const ids = new Set<string>();
  for (const id of list(admins)) {
    if (!isId(id) || ids.has(id)) continue;
    if (ids.size === max) return { ids: [...ids], truncated: true };
    ids.add(id);
  }
  return { ids: [...ids], truncated: false };
}

function adminsOf(ctx: ResolveContext): { readonly ids: readonly string[]; readonly truncated: boolean } {
  return ctx.onNobody === 'notify_admins' ? firstAdmins(ctx.admins, MAX_ADMINS) : { ids: [], truncated: false };
}

/**
 * The people paged in place of a step whose every direct target left the company (Q-40: the people of the step are not there, as a
 * member who left a layer is "on vacation"), shaped as resolveTargets pages the admins when nobody is on call: each admin with the
 * fallback marker (to admins, reason all_on_vacation), distinct valid ids in their order, at most `max` (1..MAX_ADMINS, MAX_ADMINS by
 * default) with admins_truncated past it; an explicit nobody (no_targets) when there is no admin. The single source for the worker
 * (escalation resolver, notifier fan-out) and the API (policy simulation), so the page and its preview agree.
 */
export function adminsInstead(admins: readonly string[], max: number = MAX_ADMINS): { recipients: Recipient[]; warnings: ResolveWarning[] } {
  if (!Array.isArray(admins)) throw new OnCallError('bad_option', 'admins');
  if (!isIntIn(max, 1, MAX_ADMINS)) throw new OnCallError('bad_option', 'max');
  const { ids, truncated } = firstAdmins(admins, max);
  const recipients: Recipient[] = ids.map((userId) => ({ type: 'user', userId, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }));
  if (recipients.length === 0) recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' });
  return { recipients, warnings: truncated ? [{ code: 'admins_truncated' }] : [] };
}

export interface Resolution {
  readonly recipients: readonly Recipient[];
  readonly warnings: readonly ResolveWarning[];
}

interface Assignment {
  readonly scheduleId: string;
  readonly layer: LayerKind;
  readonly userId: string;
}

/**
 * Turns targets into people at instant `at`. The list of recipients is never empty: whatever pages nobody (no targets,
 * a malformed target, an unknown schedule, an empty layer) leaves an explicit nobody entry with its reason.
 * Duplicates collapse: a person reached twice is one recipient
 * (muted only if every route to them is muted), a channel listed twice is one channel.
 * `muted` = a layer restriction forbids this severity right now.
 */
export function resolveTargets(targets: readonly Target[], at: number, ctx: ResolveContext): Resolution {
  const { recipients, warnings } = resolve(targets, at, ctx, prepared(ctx, at, at), adminsOf(ctx));
  return { recipients, warnings };
}

interface PreparedSchedule {
  readonly onCall: (t: number, kind: LayerKind) => OnCall;
  readonly ignored: readonly string[];
  /** Everybody listed in the schedule, for 'notify_members'. */
  readonly members: readonly string[];
}

/** The schedules of a context, each prepared at most once for all instants of [from, to]; null for an unknown one. */
function prepared(ctx: ResolveContext, from: number, to: number): (scheduleId: string) => PreparedSchedule | null {
  checkContext(ctx);
  assertInstant(from, 'at');
  const zones: ZoneCache = new Map();
  const known = new Map<string, PreparedSchedule>();
  return (id) => {
    const found = known.get(id);
    if (found) return found;
    const s = Object.hasOwn(ctx.schedules, id) ? ctx.schedules[id] : undefined;
    if (!s) return null;
    const members = [...new Set(list(s.layers).flatMap((l) => list(l.members)))].filter(isId);
    const made: PreparedSchedule = { onCall: onCallLookup(s, from, to, zones), ignored: ignoredEntries(s), members };
    known.set(id, made);
    return made;
  };
}

type Admins = ReturnType<typeof adminsOf>;

function resolve(
  targets: readonly Target[],
  at: number,
  ctx: ResolveContext,
  scheduleOf: (id: string) => PreparedSchedule | null,
  admins: Admins,
): Resolution & { readonly assignments: readonly Assignment[] } {
  const assignments: Assignment[] = [];
  const checked = new Set<string>();
  const recipients: Recipient[] = [];
  const warnings: ResolveWarning[] = [];
  const users = new Map<string, number>();
  const seenOther = new Set<string>();

  const addUser = (userId: string, via: { scheduleId: string; layer: LayerKind } | null, muted: boolean, fallback?: Fallback): void => {
    const at0 = users.get(userId);
    if (at0 === undefined) {
      users.set(userId, recipients.length);
      recipients.push(fallback === undefined ? { type: 'user', userId, via, muted } : { type: 'user', userId, via, muted, fallback });
      return;
    }
    const prev = recipients[at0];
    if (prev?.type !== 'user') return;
    if ((prev.fallback === undefined) === (fallback === undefined)) {
      if (prev.muted && !muted) recipients[at0] = { ...prev, muted: false };
      return;
    }
    // One direct route and one fallback route (a fallback is never muted). The entry shows the route that pages the person:
    // the direct one unless a restriction mutes it.
    if (prev.fallback === undefined) {
      if (prev.muted && fallback !== undefined) recipients[at0] = { type: 'user', userId, via, muted: false, fallback };
    } else if (!muted) {
      recipients[at0] = { type: 'user', userId, via, muted: false };
    }
  };

  const addNobody = (scheduleId: string, layer: LayerKind, reason: NobodyReason | 'unknown_schedule'): void => {
    recipients.push({ type: 'nobody', scheduleId, layer, reason });
  };
  /** Pages every member of the schedule; false when it has none. */
  const addMembers = (members: readonly string[], via: { scheduleId: string; layer: LayerKind }, reason: NobodyReason): boolean => {
    const paged = members.slice(0, 2 * MAX_MEMBERS);
    for (const m of paged) addUser(m, via, false, { to: 'members', reason });
    if (paged.length < members.length) warnings.push({ code: 'members_truncated', scheduleId: via.scheduleId });
    return paged.length > 0;
  };
  let adminsWarned = false;
  /** Pages the company admins (Q-40); false when there are none. The truncation is reported once per call. */
  const addAdmins = (via: { scheduleId: string; layer: LayerKind }, reason: Fallback['reason']): boolean => {
    for (const a of admins.ids) addUser(a, via, false, { to: 'admins', reason });
    if (admins.truncated && !adminsWarned) {
      adminsWarned = true;
      warnings.push({ code: 'admins_truncated' });
    }
    return admins.ids.length > 0;
  };

  for (const t of targets) {
    if (!isTarget(t)) {
      recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'invalid_target' });
    } else if (t.type === 'user') {
      addUser(t.userId, null, false);
    } else if (t.type === 'channel') {
      if (!seenOther.has(`c:${t.channelId}`)) {
        seenOther.add(`c:${t.channelId}`);
        recipients.push({ type: 'channel', channelId: t.channelId });
      }
    } else {
      const key = `s:${t.scheduleId}:${t.layer}`;
      if (seenOther.has(key)) continue;
      seenOther.add(key);
      const s = scheduleOf(t.scheduleId);
      if (!s) {
        const paged = ctx.onNobody === 'notify_admins' && addAdmins({ scheduleId: t.scheduleId, layer: t.layer }, 'unknown_schedule');
        if (!paged) addNobody(t.scheduleId, t.layer, 'unknown_schedule');
        continue;
      }
      if (!checked.has(t.scheduleId)) {
        checked.add(t.scheduleId);
        if (s.ignored.length > 0) warnings.push({ code: 'ignored_entries', scheduleId: t.scheduleId, paths: s.ignored });
      }
      const who = s.onCall(at, t.layer);
      if (who.userId === null) {
        const reason = who.nobody ?? 'no_layer';
        const via = { scheduleId: t.scheduleId, layer: t.layer };
        const paged = ctx.onNobody === 'notify_members' ? addMembers(s.members, via, reason) : ctx.onNobody === 'notify_admins' && addAdmins(via, reason);
        if (!paged) addNobody(t.scheduleId, t.layer, reason);
        continue;
      }
      assignments.push({ scheduleId: t.scheduleId, layer: t.layer, userId: who.userId });
      addUser(who.userId, { scheduleId: t.scheduleId, layer: t.layer }, !pagesAllowed(who, ctx.severity));
    }
  }
  if (recipients.length === 0) recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' });
  for (const { scheduleId, userId } of samePersonAcross([{ level: 1, assignments }])) warnings.push({ code: 'primary_equals_reserve', scheduleId, userId });
  return { recipients, warnings, assignments };
}

/** Targets come from a JSON column, so an element may be anything. */
function isTarget(t: Target | null): t is Target {
  if (t === null || typeof t !== 'object') return false;
  if (t.type === 'user') return isId(t.userId);
  if (t.type === 'channel') return isId(t.channelId);
  return t.type === 'schedule' && isId(t.scheduleId) && isLayerKind(t.layer);
}

interface LevelAssignments {
  readonly level: number;
  readonly assignments: readonly Assignment[];
}

/** People reached both as the primary and as the reserve of one schedule, with every level that reaches them so (in the given order). */
function samePersonAcross(levels: readonly LevelAssignments[]): { readonly scheduleId: string; readonly userId: string; readonly levels: readonly number[] }[] {
  const found = new Map<string, { scheduleId: string; userId: string; kinds: Set<LayerKind>; levels: Set<number> }>();
  for (const { level, assignments } of levels) {
    for (const { scheduleId, layer, userId } of assignments) {
      const key = JSON.stringify([scheduleId, userId]);
      const entry = found.get(key) ?? { scheduleId, userId, kinds: new Set<LayerKind>(), levels: new Set<number>() };
      entry.kinds.add(layer);
      entry.levels.add(level);
      found.set(key, entry);
    }
  }
  return [...found.values()].filter((e) => e.kinds.size === 2).map((e) => ({ scheduleId: e.scheduleId, userId: e.userId, levels: [...e.levels] }));
}

/** R2: the reserve of a later level is the person the primary level has already paged, so that level wakes nobody new. */
export interface PolicyWarning {
  readonly code: 'primary_equals_reserve';
  readonly scheduleId: string;
  readonly userId: string;
  readonly cycle: number;
  /** 1-based numbers of the levels that reach the person, ascending. */
  readonly levels: readonly number[];
}

/** The same check over a whole policy as if all its levels fired at `at`. Empty for a policy that cannot be planned. */
export function policyWarnings(policy: Policy, at: number, ctx: ResolveContext): PolicyWarning[] {
  const scheduleOf = prepared(ctx, at, at);
  if (!isPlannable(policy)) return [];
  const admins = adminsOf(ctx);
  const levels = policy.levels.map((lv, i) => ({ level: i + 1, assignments: resolve(lv.targets, at, ctx, scheduleOf, admins).assignments }));
  return samePersonAcross(levels).map((w) => ({ code: 'primary_equals_reserve', cycle: 0, ...w }));
}

export interface SimulationRow {
  readonly index: number;
  readonly cycle: number;
  readonly level: number;
  readonly at: number;
  /** Minutes since the incident started. */
  readonly offsetMin: number;
  readonly recipients: readonly Recipient[];
  readonly warnings: readonly ResolveWarning[];
}

export interface Simulation {
  readonly rows: readonly SimulationRow[];
  /** Findings across the levels of one cycle, each level taken at its own time. */
  readonly warnings: readonly PolicyWarning[];
  /** What happens after the last level ("if nobody acks"): repeat the cycle, with the explicit pause. */
  readonly afterLast: { readonly repeatTimes: number; readonly pauseMin: number };
}

/**
 * The test run of R2: when each level fires (assuming on-time sends) and who gets it, if nobody acks. Where nobody is on
 * call, a row shows the fallback of `ctx.onNobody`: the people paged instead carry `fallback` (Q-40: the admins), or an
 * explicit nobody entry stays.
 */
export function simulate(policy: Policy, startedAt: number, options: PlanOptions, ctx: ResolveContext): Simulation {
  checkContext(ctx);
  const cycles = new Map<number, LevelAssignments[]>();
  const plan = buildPlan(policy, startedAt, options);
  const scheduleOf = prepared(ctx, startedAt, plan[plan.length - 1]?.at ?? startedAt);
  const admins = adminsOf(ctx);
  const rows = plan.map((p) => {
    const r = resolve(p.targets, p.at, ctx, scheduleOf, admins);
    const cycle = cycles.get(p.cycle) ?? [];
    cycle.push({ level: p.level, assignments: r.assignments });
    cycles.set(p.cycle, cycle);
    return { index: p.index, cycle: p.cycle, level: p.level, at: p.at, offsetMin: Math.round((p.at - startedAt) / MINUTE), recipients: r.recipients, warnings: r.warnings };
  });
  const warnings = [...cycles].flatMap(([cycle, levels]) => samePersonAcross(levels).map((w): PolicyWarning => ({ code: 'primary_equals_reserve', cycle, ...w })));
  return { rows, warnings, afterLast: { repeatTimes: policy.repeatTimes, pauseMin: options.repeatPauseMin } };
}

// ---- The policy copy of an incident (Q-56 A) ----

/**
 * The escalation policy as it was when the incident opened, with the pause between cycles (Q-19) it was run with.
 * Plain JSON, one column of the incident. Edits of the live policy never reach it; every lookup of an incident uses it.
 */
export interface PolicySnapshot {
  readonly policyId: string;
  readonly version: number;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly levels: readonly PolicyLevel[];
}

const bad = (field: string): never => {
  throw new OnCallError('invalid_policy', field);
};

/** Ids of a copy are ASCII only (uuids and the like): the stored size is then known, in characters and in bytes alike. */
const SNAPSHOT_ID = /^[A-Za-z0-9_-]+$/;

/** True for an id that a policy copy accepts: 1..MAX_SNAPSHOT_ID_LENGTH characters of [A-Za-z0-9_-]. */
export function isSnapshotId(x: unknown): x is string {
  return typeof x === 'string' && x.length <= MAX_SNAPSHOT_ID_LENGTH && SNAPSHOT_ID.test(x);
}

function copyId(x: unknown, field: string): string {
  return isSnapshotId(x) ? x : bad(field);
}

function copyTarget(t: unknown, field: string): Target {
  if (t === null || typeof t !== 'object') return bad(field);
  const o = t as Record<string, unknown>;
  if (o.type === 'user') return { type: 'user', userId: copyId(o.userId, `${field}.userId`) };
  if (o.type === 'channel') return { type: 'channel', channelId: copyId(o.channelId, `${field}.channelId`) };
  if (o.type === 'schedule' && isLayerKind(o.layer)) return { type: 'schedule', scheduleId: copyId(o.scheduleId, `${field}.scheduleId`), layer: o.layer };
  return bad(field);
}

/**
 * The copy as Postgres `jsonb::text` prints it (a space after `:` and `,`), which is what a CHECK on octet_length sees.
 * Strings of a copy are ASCII without `:` or `,` (ids are [A-Za-z0-9_-], the rest are fixed words), so a plain replace is exact.
 * Key order does not change the length.
 */
export function snapshotText(snapshot: PolicySnapshot): string {
  return JSON.stringify(snapshot).replace(/([:,])/g, '$1 ');
}

/** UTF-8 bytes of `snapshotText`, the number the stored column is bounded by (`MAX_SNAPSHOT_JSON_BYTES`). */
export function snapshotBytes(snapshot: PolicySnapshot): number {
  return new TextEncoder().encode(snapshotText(snapshot)).length;
}

/**
 * Strict copy of anything that claims to be a policy (a live one at opening, a stored column later): only the known fields,
 * every number whole and bounded, every id ASCII, every target well formed, no holes in the arrays, and the text of the
 * copy within MAX_SNAPSHOT_JSON_BYTES. Throws `invalid_policy` naming the first bad field (`size` for the bound); never
 * returns a policy that could not be planned (a bad copy is an error, not the end of the escalation).
 * If this fails when an incident opens, T-050 refuses to open it and reports; the editor-side `validatePolicy` applies the
 * same id rules and the same bound, so an edited policy that passed it never gets here.
 */
function copyPolicy(x: unknown, id: unknown, repeatPauseMin: unknown): PolicySnapshot {
  if (x === null || typeof x !== 'object') return bad('policy');
  const p = x as Record<string, unknown>;
  const levelsIn = p.levels;
  if (!Array.isArray(levelsIn) || levelsIn.length < 1 || levelsIn.length > MAX_LEVELS) return bad('levels');
  const policyId = copyId(id, 'policyId');
  if (!isIntIn(p.version, 1, Number.MAX_SAFE_INTEGER)) return bad('version');
  if (!isIntIn(p.repeatTimes, 0, MAX_REPEAT_TIMES)) return bad('repeatTimes');
  if (!isIntIn(repeatPauseMin, 0, MAX_REPEAT_PAUSE_MIN)) return bad('repeatPauseMin');
  const levels: PolicyLevel[] = [];
  for (let i = 0; i < levelsIn.length; i++) {
    const lv: unknown = levelsIn[i]; // by index: a hole is undefined and refused
    const l = lv !== null && typeof lv === 'object' ? (lv as Record<string, unknown>) : bad(`levels.${i}`);
    const last = i === levelsIn.length - 1;
    // the delay of the last level is ignored (the pause applies), so a stored one is normalised to 0
    if (!isIntIn(l.delayMin, last ? 0 : MIN_DELAY_MIN, MAX_DELAY_MIN)) return bad(`levels.${i}.delayMin`);
    const targetsIn: unknown = l.targets;
    if (!Array.isArray(targetsIn) || targetsIn.length > MAX_TARGETS_PER_LEVEL) return bad(`levels.${i}.targets`);
    const targets: Target[] = [];
    for (let j = 0; j < targetsIn.length; j++) targets.push(copyTarget(targetsIn[j], `levels.${i}.targets.${j}`));
    levels.push({ delayMin: last ? 0 : l.delayMin, targets });
  }
  const copy: PolicySnapshot = { policyId, version: p.version, repeatTimes: p.repeatTimes, repeatPauseMin, levels };
  if (snapshotBytes(copy) > MAX_SNAPSHOT_JSON_BYTES) return bad('size');
  return copy;
}

/** The copy taken when an incident opens. `options.repeatPauseMin` is the explicit pause (Q-19). */
export function snapshotPolicy(policy: Policy, options: PlanOptions): PolicySnapshot {
  return copyPolicy(policy, policy.id, options.repeatPauseMin);
}

/** A copy read back from its column (any JSON). Same checks as `snapshotPolicy`; a damaged copy throws `invalid_policy`. */
export function readSnapshot(stored: unknown): PolicySnapshot {
  if (stored === null || typeof stored !== 'object') return bad('snapshot');
  // `policyId` is required here: the `id` of a live policy is not a stored field
  return copyPolicy(stored, (stored as Record<string, unknown>).policyId, (stored as Record<string, unknown>).repeatPauseMin);
}

/** The copy as a policy, for `nextStep`, `buildPlan` and `simulate`; the options carry its own pause. */
export function snapshotPlan(snapshot: PolicySnapshot): { readonly policy: Policy; readonly options: PlanOptions } {
  const s = readSnapshot(snapshot);
  return { policy: { id: s.policyId, version: s.version, repeatTimes: s.repeatTimes, levels: s.levels }, options: { repeatPauseMin: s.repeatPauseMin } };
}

/**
 * One step of the copied plan, shaped for core/incidents (`EscalationStep` plus the targets): `afterMs` is the wait before
 * it (after the step index - 1; 0 for the first step of a plan), `gapMs` the wait after it (null = the last step).
 */
export interface StepLookup {
  readonly index: number;
  readonly cycle: number;
  readonly level: number;
  readonly afterMs: number;
  readonly gapMs: number | null;
  readonly targets: readonly Target[];
}

export interface LookupOptions {
  /** Global index at which the current plan began: 0, or the one stored by `restartPlan`. Required: a missing value is never taken for 0. */
  readonly planBase: number;
  /** What the incident remembers about its copy; another id or version is `stale_policy`. */
  readonly expect?: { readonly policyId: string; readonly version: number };
}

/**
 * The step at the global `index` of the copy. Null ONLY when the index lies past the end of a sound plan. A copy that is
 * damaged (`invalid_policy`), is not the one the incident expects (`stale_policy`) or an index before the plan began
 * (`bad_state`) throws: the caller writes nothing and the timer stays due.
 */
export function lookupStep(stored: unknown, index: number, options: LookupOptions): StepLookup | null {
  const s = readSnapshot(stored);
  if (!isIntIn(index, 0, Number.MAX_SAFE_INTEGER - 1)) throw new OnCallError('bad_option', 'index');
  const planBase: unknown = (options as Partial<LookupOptions> | null | undefined)?.planBase;
  if (!isIntIn(planBase, 0, index)) throw new OnCallError('bad_state', 'planBase');
  const { expect } = options;
  if (expect !== undefined && (expect.policyId !== s.policyId || expect.version !== s.version)) throw new OnCallError('stale_policy', 'policy');
  const { policy, options: plan } = snapshotPlan(s);
  const pos = index - planBase;
  if (pos >= totalSteps(policy)) return null;
  const n = policy.levels.length;
  const last = pos + 1 >= totalSteps(policy);
  return {
    index,
    cycle: Math.floor(pos / n),
    level: (pos % n) + 1,
    afterMs: pos === 0 ? 0 : gapAfter(policy, pos - 1, plan),
    gapMs: last ? null : gapAfter(policy, pos, plan),
    targets: policy.levels[pos % n]?.targets ?? [],
  };
}
