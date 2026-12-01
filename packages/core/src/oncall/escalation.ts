import { MINUTE } from './time.ts';
import { onCallAt, pagesAllowed } from './schedule.ts';
import type { LayerKind, NobodyReason, Schedule, Severity } from './types.ts';

export type Target =
  | { readonly type: 'schedule'; readonly scheduleId: string; readonly layer: LayerKind }
  | { readonly type: 'user'; readonly userId: string }
  | { readonly type: 'channel'; readonly channelId: string };

/** `delayMin` is how long to wait at this level for an ack before the next level (BUSINESS_LOGIC: escalate_at = now + delay of the current level). */
export interface PolicyLevel {
  readonly delayMin: number;
  readonly targets: readonly Target[];
}

export interface Policy {
  readonly id: string;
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

function repeats(p: Policy): number {
  return Number.isFinite(p.repeatTimes) ? Math.max(0, Math.floor(p.repeatTimes)) : 0;
}

function checkPause(o: PlanOptions): void {
  if (!Number.isFinite(o.repeatPauseMin) || o.repeatPauseMin < 0) throw new RangeError('repeatPauseMin must be a finite number >= 0');
}

/** All notifications of an incident that starts at `startedAt`: (at, level, targets), in time order. */
export function buildPlan(policy: Policy, startedAt: number, options: PlanOptions): PlanStep[] {
  checkPause(options);
  const n = policy.levels.length;
  if (n === 0) return [];
  const offsets: number[] = [];
  let acc = 0;
  for (const lv of policy.levels) {
    offsets.push(acc);
    acc += lv.delayMin;
  }
  // The delay of the last level is not part of the cycle: after it comes the explicit repeat pause.
  const last = policy.levels[n - 1];
  const cycleMin = acc - (last ? last.delayMin : 0) + options.repeatPauseMin;
  const plan: PlanStep[] = [];
  for (let cycle = 0; cycle <= repeats(policy); cycle++) {
    policy.levels.forEach((lv, i) => {
      plan.push({ index: plan.length, cycle, level: i + 1, at: startedAt + Math.round((cycle * cycleMin + (offsets[i] ?? 0)) * MINUTE), targets: lv.targets });
    });
  }
  return plan;
}

export interface EscalationState {
  readonly startedAt: number;
  /** Plan steps already sent. */
  readonly sentCount: number;
  readonly acked: boolean;
  readonly ackedAt?: number;
  /** Mirrors incidents.escalated: true from the moment the second step is about to be sent. */
  readonly escalated: boolean;
  /** userId -> instant until which repeat notifications to them are muted. */
  readonly snoozedUntil: Readonly<Record<string, number>>;
}

export function startEscalation(startedAt: number): EscalationState {
  return { startedAt, sentCount: 0, acked: false, escalated: false, snoozedUntil: {} };
}

/** Ack on any level cancels everything that is still to come; repeated acks change nothing. */
export function acknowledge(state: EscalationState, now: number): EscalationState {
  return state.acked ? state : { ...state, acked: true, ackedAt: now };
}

/** Snooze mutes repeats for one person for `minutes`. It never touches the plan: escalation continues. */
export function snooze(state: EscalationState, userId: string, now: number, minutes: number): EscalationState {
  if (!(minutes > 0) || !Number.isFinite(minutes)) return state;
  return { ...state, snoozedUntil: { ...state.snoozedUntil, [userId]: now + minutes * MINUTE } };
}

export function isSnoozed(state: EscalationState, userId: string, now: number): boolean {
  const until = state.snoozedUntil[userId];
  return until !== undefined && now < until;
}

/** Steps that are still to be sent; empty after ack (the callers delete the deferred jobs of the incident). */
export function pendingSteps(policy: Policy, state: EscalationState, options: PlanOptions): PlanStep[] {
  return state.acked ? [] : buildPlan(policy, state.startedAt, options).slice(state.sentCount);
}

export type NextStep =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'done' }
  | { readonly kind: 'wait'; readonly at: number }
  | {
      readonly kind: 'send';
      readonly step: PlanStep;
      /**
       * Persist this state (escalated flag included) and `escalateAt` BEFORE the notification is sent
       * (same transaction as the outbox rows). Then send `step.targets`.
       */
      readonly state: EscalationState;
      /** Value for incidents.escalate_at: when the next step is due, null when nothing follows. */
      readonly escalateAt: number | null;
    };

/** What to do now. One step per call: when several are overdue the caller calls again with the new state. */
export function nextStep(policy: Policy, state: EscalationState, now: number, options: PlanOptions): NextStep {
  if (state.acked) return { kind: 'cancelled' };
  const plan = buildPlan(policy, state.startedAt, options);
  const step = plan[state.sentCount];
  if (!step) return { kind: 'done' };
  if (now < step.at) return { kind: 'wait', at: step.at };
  const following = plan[state.sentCount + 1];
  return {
    kind: 'send',
    step,
    state: { ...state, sentCount: state.sentCount + 1, escalated: state.escalated || step.index > 0 },
    escalateAt: following ? following.at : null,
  };
}

export type Recipient =
  | { readonly type: 'user'; readonly userId: string; readonly via: { readonly scheduleId: string; readonly layer: LayerKind } | null; readonly muted: boolean }
  | { readonly type: 'channel'; readonly channelId: string }
  | { readonly type: 'nobody'; readonly scheduleId: string; readonly layer: LayerKind; readonly reason: NobodyReason | 'unknown_schedule' };

export interface ResolveContext {
  readonly schedules: Readonly<Record<string, Schedule>>;
  readonly severity: Severity;
}

/** Turns targets into people at instant `at`. `muted` = a layer restriction forbids this severity right now. */
export function resolveTargets(targets: readonly Target[], at: number, ctx: ResolveContext): Recipient[] {
  return targets.map((t): Recipient => {
    if (t.type === 'user') return { type: 'user', userId: t.userId, via: null, muted: false };
    if (t.type === 'channel') return { type: 'channel', channelId: t.channelId };
    const s = ctx.schedules[t.scheduleId];
    if (!s) return { type: 'nobody', scheduleId: t.scheduleId, layer: t.layer, reason: 'unknown_schedule' };
    const who = onCallAt(s, at, t.layer);
    if (who.userId === null) return { type: 'nobody', scheduleId: t.scheduleId, layer: t.layer, reason: who.nobody ?? 'no_layer' };
    return { type: 'user', userId: who.userId, via: { scheduleId: t.scheduleId, layer: t.layer }, muted: !pagesAllowed(who, ctx.severity) };
  });
}

export interface SimulationRow {
  readonly index: number;
  readonly cycle: number;
  readonly level: number;
  readonly at: number;
  /** Minutes since the incident started. */
  readonly offsetMin: number;
  readonly recipients: readonly Recipient[];
}

export interface Simulation {
  readonly rows: readonly SimulationRow[];
  /** What happens after the last level ("if nobody acks"): repeat the cycle, with the explicit pause. */
  readonly afterLast: { readonly repeatTimes: number; readonly pauseMin: number };
}

/** The test run of R2: when each level fires and who gets it, if nobody acks. */
export function simulate(policy: Policy, startedAt: number, options: PlanOptions, ctx: ResolveContext): Simulation {
  const rows = buildPlan(policy, startedAt, options).map((p) => ({
    index: p.index,
    cycle: p.cycle,
    level: p.level,
    at: p.at,
    offsetMin: Math.round((p.at - startedAt) / MINUTE),
    recipients: resolveTargets(p.targets, p.at, ctx),
  }));
  return { rows, afterLast: { repeatTimes: repeats(policy), pauseMin: options.repeatPauseMin } };
}
