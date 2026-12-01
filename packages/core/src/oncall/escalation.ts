import { MAX_LEVELS, MAX_REPEAT_TIMES, MAX_TARGETS_PER_LEVEL } from './config.ts';
import { onCallAt, pagesAllowed } from './schedule.ts';
import { MINUTE } from './time.ts';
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
   * Bumped on every edit. An incident keeps working with the policy it started with (snapshot rule):
   * `nextStep` refuses a policy whose version differs from the one stored in the state.
   */
  readonly version: number;
  /** How many times the whole cycle repeats after the first pass. */
  readonly repeatTimes: number;
  readonly levels: readonly PolicyLevel[];
}

export interface PlanOptions {
  /**
   * Pause between the last level of a cycle and the first level of the next (open question Q-19).
   * No default on purpose: the owner decides. Minutes, finite and >= 0.
   */
  readonly repeatPauseMin: number;
}

function checkPause(o: PlanOptions): void {
  if (!Number.isFinite(o.repeatPauseMin) || o.repeatPauseMin < 0) throw new RangeError('repeatPauseMin must be a finite number >= 0');
}

/** True when the policy can be planned: sane level count, finite delays, bounded repeats. Validation gives the reasons. */
export function isPlannable(p: Policy): boolean {
  const n = p.levels.length;
  if (n < 1 || n > MAX_LEVELS) return false;
  if (!Number.isInteger(p.repeatTimes) || p.repeatTimes < 0 || p.repeatTimes > MAX_REPEAT_TIMES) return false;
  return p.levels.every((lv, i) => lv.targets.length <= MAX_TARGETS_PER_LEVEL && Number.isFinite(lv.delayMin) && lv.delayMin >= 0 && (i === n - 1 || lv.delayMin > 0));
}

function totalSteps(p: Policy): number {
  return p.levels.length * (p.repeatTimes + 1);
}

/** Minutes between sending step `index` and the due time of the next one. */
function gapAfterMin(p: Policy, index: number, o: PlanOptions): number {
  const level = index % p.levels.length;
  return level < p.levels.length - 1 ? (p.levels[level]?.delayMin ?? 0) : o.repeatPauseMin;
}

export interface PlanStep {
  /** Position in the whole plan, 0-based. */
  readonly index: number;
  /** 0 for the first pass, 1.. for repeats. */
  readonly cycle: number;
  /** 1-based level number inside the cycle. */
  readonly level: number;
  readonly at: number;
  readonly targets: readonly Target[];
}

function stepAt(p: Policy, index: number, at: number): PlanStep {
  const n = p.levels.length;
  return { index, cycle: Math.floor(index / n), level: (index % n) + 1, at, targets: p.levels[index % n]?.targets ?? [] };
}

/**
 * The nominal schedule if every step is sent exactly on time: (at, level, targets) in time order.
 * It is for display and simulation; the real due time of a step comes from the actual send of the previous one.
 */
export function buildPlan(policy: Policy, startedAt: number, options: PlanOptions): PlanStep[] {
  checkPause(options);
  if (!isPlannable(policy)) return [];
  const out: PlanStep[] = [];
  let at = startedAt;
  for (let i = 0; i < totalSteps(policy); i++) {
    out.push(stepAt(policy, i, at));
    at += Math.round(gapAfterMin(policy, i, options) * MINUTE);
  }
  return out;
}

export interface EscalationState {
  readonly policyId: string;
  readonly policyVersion: number;
  readonly startedAt: number;
  /** Steps already sent. */
  readonly sentCount: number;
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
  return { policyId: policy.id, policyVersion: policy.version, startedAt, sentCount: 0, lastSentAt: null, acked: false, resolved: false, escalated: false, snoozedUntil: {} };
}

/** Ack on any level cancels everything that is still to come; repeated acks change nothing. */
export function acknowledge(state: EscalationState, now: number): EscalationState {
  return state.acked ? state : { ...state, acked: true, ackedAt: now };
}

/** The incident is resolved: no further step is sent. */
export function markResolved(state: EscalationState, now: number): EscalationState {
  return state.resolved ? state : { ...state, resolved: true, resolvedAt: now };
}

function dueAt(policy: Policy, state: EscalationState, o: PlanOptions): number {
  return state.lastSentAt === null || state.sentCount === 0 ? state.startedAt : state.lastSentAt + Math.round(gapAfterMin(policy, state.sentCount - 1, o) * MINUTE);
}

/** Steps still to be sent, with nominal times chained from the real last send; empty after ack or resolve. */
export function pendingSteps(policy: Policy, state: EscalationState, options: PlanOptions): PlanStep[] {
  checkPause(options);
  if (state.acked || state.resolved || !isPlannable(policy)) return [];
  const out: PlanStep[] = [];
  let at = dueAt(policy, state, options);
  for (let i = state.sentCount; i < totalSteps(policy); i++) {
    out.push(stepAt(policy, i, at));
    at += Math.round(gapAfterMin(policy, i, options) * MINUTE);
  }
  return out;
}

/**
 * What the caller must write for a step, as one atomic compare-and-set (the lock/CAS contract):
 *
 *   UPDATE incident SET sent_count = set.sentCount, last_sent_at = set.lastSentAt, escalated = set.escalated,
 *                       escalate_at = set.escalateAt
 *   WHERE id = ? AND sent_count = expect.sentCount AND acked_at IS NULL AND status <> 'resolved'
 *
 * in the same transaction as the outbox rows of the step. Zero rows updated means another worker already sent this
 * step, or an ack/resolve won the race: drop the decision and send nothing. Only after the commit may the
 * notifications leave. The escalated flag is stored with the step, never after it.
 */
export interface StepPatch {
  readonly expect: { readonly sentCount: number; readonly acked: false; readonly resolved: false };
  readonly set: { readonly sentCount: number; readonly lastSentAt: number; readonly escalated: boolean; readonly escalateAt: number | null };
}

/** In-memory reference of the compare-and-set above: the new state, or null when the expectations no longer hold. */
export function applyStepPatch(state: EscalationState, patch: StepPatch): EscalationState | null {
  if (state.sentCount !== patch.expect.sentCount || state.acked || state.resolved) return null;
  return { ...state, sentCount: patch.set.sentCount, lastSentAt: patch.set.lastSentAt, escalated: patch.set.escalated };
}

export type NextStep =
  | { readonly kind: 'cancelled'; readonly reason: 'acked' | 'resolved' }
  | { readonly kind: 'done' }
  | { readonly kind: 'wait'; readonly at: number }
  | { readonly kind: 'stale_policy'; readonly expectedVersion: number; readonly actualVersion: number }
  | { readonly kind: 'invalid_policy' }
  | { readonly kind: 'send'; readonly step: PlanStep; readonly patch: StepPatch; readonly state: EscalationState };

/**
 * What to do now. One step per call, computed by arithmetic (the plan is never built here).
 * The due time of a step is the actual send time of the previous one plus that level's delay, so after an outage
 * the levels do not fire in one burst: the first overdue step is sent now and the next waits its full delay.
 */
export function nextStep(policy: Policy, state: EscalationState, now: number, options: PlanOptions): NextStep {
  checkPause(options);
  if (state.resolved) return { kind: 'cancelled', reason: 'resolved' };
  if (state.acked) return { kind: 'cancelled', reason: 'acked' };
  if (policy.id !== state.policyId || policy.version !== state.policyVersion) return { kind: 'stale_policy', expectedVersion: state.policyVersion, actualVersion: policy.version };
  if (!isPlannable(policy)) return { kind: 'invalid_policy' };
  if (state.sentCount >= totalSteps(policy)) return { kind: 'done' };
  const due = dueAt(policy, state, options);
  if (now < due) return { kind: 'wait', at: due };
  const index = state.sentCount;
  const hasNext = index + 1 < totalSteps(policy);
  const escalated = state.escalated || index > 0;
  return {
    kind: 'send',
    step: stepAt(policy, index, due),
    patch: {
      expect: { sentCount: index, acked: false, resolved: false },
      set: { sentCount: index + 1, lastSentAt: now, escalated, escalateAt: hasNext ? now + Math.round(gapAfterMin(policy, index, options) * MINUTE) : null },
    },
    state: { ...state, sentCount: index + 1, lastSentAt: now, escalated },
  };
}

/** What snooze mutes (Q-40). BUSINESS_LOGIC only says "repeats", so the owner picks the meaning. */
export type SnoozeMutes = 'nothing_in_escalation' | 'repeat_cycles' | 'all_steps_after_first';

/** Snooze mutes one person for `minutes`; a shorter snooze never shortens a longer one. It never touches the plan. */
export function snooze(state: EscalationState, userId: string, now: number, minutes: number): EscalationState {
  if (!(minutes > 0) || !Number.isFinite(minutes)) return state;
  const until = now + minutes * MINUTE;
  const current = state.snoozedUntil[userId];
  return current !== undefined && current >= until ? state : { ...state, snoozedUntil: { ...state.snoozedUntil, [userId]: until } };
}

export function isSnoozed(state: EscalationState, userId: string, now: number): boolean {
  const until = state.snoozedUntil[userId];
  return until !== undefined && now < until;
}

/** True when the person's snooze silences this step for them. The step itself is still sent (to everyone else). */
export function isMutedBySnooze(state: EscalationState, userId: string, step: Pick<PlanStep, 'index' | 'cycle'>, now: number, mutes: SnoozeMutes): boolean {
  if (!isSnoozed(state, userId, now)) return false;
  if (mutes === 'nothing_in_escalation') return false;
  return mutes === 'repeat_cycles' ? step.cycle > 0 : step.index > 0;
}

export type Recipient =
  | { readonly type: 'user'; readonly userId: string; readonly via: { readonly scheduleId: string; readonly layer: LayerKind } | null; readonly muted: boolean }
  | { readonly type: 'channel'; readonly channelId: string }
  | { readonly type: 'nobody'; readonly scheduleId: string; readonly layer: LayerKind; readonly reason: NobodyReason | 'unknown_schedule' };

export type ResolveWarning = { readonly code: 'primary_equals_reserve'; readonly scheduleId: string; readonly userId: string };

export interface ResolveContext {
  readonly schedules: Readonly<Record<string, Schedule>>;
  readonly severity: Severity;
  /** Q-40: when a schedule target resolves to nobody, skip it (an explicit nobody entry) or page every member of the schedule. */
  readonly onNobody: 'skip' | 'notify_members';
}

export interface Resolution {
  readonly recipients: readonly Recipient[];
  readonly warnings: readonly ResolveWarning[];
}

/**
 * Turns targets into people at instant `at`. Duplicates collapse: a person reached twice is one recipient
 * (muted only if every route to them is muted), a channel listed twice is one channel.
 * `muted` = a layer restriction forbids this severity right now.
 */
export function resolveTargets(targets: readonly Target[], at: number, ctx: ResolveContext): Resolution {
  const recipients: Recipient[] = [];
  const warnings: ResolveWarning[] = [];
  const users = new Map<string, number>();
  const seenOther = new Set<string>();
  const byLayer = new Map<string, Map<LayerKind, string>>();

  const addUser = (userId: string, via: { scheduleId: string; layer: LayerKind } | null, muted: boolean): void => {
    const at0 = users.get(userId);
    if (at0 === undefined) {
      users.set(userId, recipients.length);
      recipients.push({ type: 'user', userId, via, muted });
      return;
    }
    const prev = recipients[at0];
    if (prev?.type === 'user' && prev.muted && !muted) recipients[at0] = { ...prev, muted: false };
  };

  for (const t of targets) {
    if (t.type === 'user') {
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
      const s = ctx.schedules[t.scheduleId];
      if (!s) {
        recipients.push({ type: 'nobody', scheduleId: t.scheduleId, layer: t.layer, reason: 'unknown_schedule' });
        continue;
      }
      const who = onCallAt(s, at, t.layer);
      if (who.userId === null) {
        if (ctx.onNobody === 'notify_members') {
          for (const m of new Set(s.layers.flatMap((l) => l.members))) addUser(m, { scheduleId: t.scheduleId, layer: t.layer }, false);
        } else {
          recipients.push({ type: 'nobody', scheduleId: t.scheduleId, layer: t.layer, reason: who.nobody ?? 'no_layer' });
        }
        continue;
      }
      const layers = byLayer.get(t.scheduleId) ?? new Map<LayerKind, string>();
      layers.set(t.layer, who.userId);
      byLayer.set(t.scheduleId, layers);
      addUser(who.userId, { scheduleId: t.scheduleId, layer: t.layer }, !pagesAllowed(who, ctx.severity));
    }
  }
  for (const [scheduleId, layers] of byLayer) {
    const p = layers.get('primary');
    if (p !== undefined && p === layers.get('secondary')) warnings.push({ code: 'primary_equals_reserve', scheduleId, userId: p });
  }
  return { recipients, warnings };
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
  /** What happens after the last level ("if nobody acks"): repeat the cycle, with the explicit pause. */
  readonly afterLast: { readonly repeatTimes: number; readonly pauseMin: number };
}

/** The test run of R2: when each level fires (assuming on-time sends) and who gets it, if nobody acks. */
export function simulate(policy: Policy, startedAt: number, options: PlanOptions, ctx: ResolveContext): Simulation {
  const rows = buildPlan(policy, startedAt, options).map((p) => {
    const r = resolveTargets(p.targets, p.at, ctx);
    return { index: p.index, cycle: p.cycle, level: p.level, at: p.at, offsetMin: Math.round((p.at - startedAt) / MINUTE), recipients: r.recipients, warnings: r.warnings };
  });
  return { rows, afterLast: { repeatTimes: policy.repeatTimes, pauseMin: options.repeatPauseMin } };
}
