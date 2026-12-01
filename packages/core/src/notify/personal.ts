// Personal notification rules of a user (BUSINESS_LOGIC 6, DATA_MODEL user_rules, mockup X1).
import type { ChannelRef } from './routing.ts';
import { addDays, isValidInstant, isValidTimeZone, localParts, parseTimeOfDay, zonedInstants } from './tz.ts';

export type PersonalChannel = 'push' | 'telegram' | 'email';
export type RuleSeverity = 'warning' | 'critical';

export interface QuietHours {
  /** "HH:MM" (or Postgres "HH:MM:00") in the time zone of the user. */
  readonly from: string;
  readonly to: string;
}

export interface RuleStep {
  readonly channel: PersonalChannel;
  readonly delayS: number;
}

export interface UserRule {
  readonly severity: RuleSeverity;
  readonly steps: readonly RuleStep[];
  readonly quietHours: QuietHours | null;
  readonly onlyOnShift: boolean;
}

export interface UserContact {
  readonly type: PersonalChannel;
  readonly value: string;
  readonly verifiedAtMs: number | null;
}

/** Verified means a real time; NaN, undefined and 0-less garbage do not count. */
export function isVerified(c: UserContact): boolean {
  return typeof c.verifiedAtMs === 'number' && Number.isFinite(c.verifiedAtMs);
}

export type RuleError =
  | { readonly code: 'rule.quiet_hours.invalid_time'; readonly field: 'from' | 'to' }
  | { readonly code: 'rule.quiet_hours.empty_window' }
  | { readonly code: 'rule.steps.empty' }
  | { readonly code: 'rule.step.invalid_delay'; readonly index: number }
  | { readonly code: 'rule.step.delay_too_large'; readonly index: number }
  | { readonly code: 'rule.step.unknown_channel'; readonly index: number };

const PERSONAL: readonly string[] = ['push', 'telegram', 'email'];

export interface RuleLimits {
  /** Longest delay of a step in seconds. The spec gives no number: a parameter. */
  readonly maxDelayS: number;
}

export function validateUserRule(rule: UserRule, limits: RuleLimits): RuleError[] {
  const errors: RuleError[] = [];
  if (!rule.steps.length) errors.push({ code: 'rule.steps.empty' });
  rule.steps.forEach((s, index) => {
    if (typeof s.delayS !== 'number' || !Number.isFinite(s.delayS) || s.delayS < 0) errors.push({ code: 'rule.step.invalid_delay', index });
    else if (s.delayS > limits.maxDelayS) errors.push({ code: 'rule.step.delay_too_large', index });
    if (!PERSONAL.includes(s.channel)) errors.push({ code: 'rule.step.unknown_channel', index });
  });
  const q = rule.quietHours;
  if (q) {
    const f = parseTimeOfDay(q.from);
    const t = parseTimeOfDay(q.to);
    if (!f) errors.push({ code: 'rule.quiet_hours.invalid_time', field: 'from' });
    if (!t) errors.push({ code: 'rule.quiet_hours.invalid_time', field: 'to' });
    if (f && t && f.hour === t.hour && f.minute === t.minute) errors.push({ code: 'rule.quiet_hours.empty_window' });
  }
  return errors;
}

/**
 * Is the instant inside quiet hours of the zone? The window may cross midnight (22:00-08:00).
 * It is judged by the wall clock of the zone, so DST shifts move it with the clock.
 * An invalid window (bad time, from == to) is never quiet: validateUserRule reports it.
 * Throws RangeError for an unknown time zone or an instant out of range.
 */
export function isQuiet(atMs: number, quiet: QuietHours, timeZone: string): boolean {
  const p = localParts(atMs, timeZone);
  const f = parseTimeOfDay(quiet.from);
  const t = parseTimeOfDay(quiet.to);
  if (!f || !t) return false;
  const now = p.hour * 60 + p.minute;
  const from = f.hour * 60 + f.minute;
  const to = t.hour * 60 + t.minute;
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/**
 * The next instant after atMs at which the wall clock shows the end of the window; null for an invalid window.
 * In a DST overlap the first occurrence after atMs is used, so the end is right on both passes of the repeated hour.
 */
export function quietHoursEnd(atMs: number, quiet: QuietHours, timeZone: string): number | null {
  const f = parseTimeOfDay(quiet.from);
  const t = parseTimeOfDay(quiet.to);
  if (!f || !t || (f.hour === t.hour && f.minute === t.minute)) return null;
  const p = localParts(atMs, timeZone);
  const today = { year: p.year, month: p.month, day: p.day };
  for (const d of [addDays(today, -1), today, addDays(today, 1), addDays(today, 2)]) {
    for (const end of zonedInstants(d, t.hour, t.minute, timeZone)) if (end > atMs) return end;
  }
  return null;
}

export type SkipReason = 'no_contact' | 'unverified' | 'quiet_hours';

export interface PlannedStep {
  readonly channel: PersonalChannel;
  readonly delayS: number;
  /** When the message is due; for a postponed step the end of quiet hours. */
  readonly sendAtMs: number;
  readonly postponed: boolean;
  /** Verified contacts of the channel: where to send. */
  readonly contacts: readonly UserContact[];
}

export type PlanProblem =
  | { readonly code: 'plan.invalid_time_zone' }
  | { readonly code: 'plan.invalid_instant' };

export interface PersonalPlan {
  readonly status: 'deliver' | 'no_rule' | 'not_on_shift' | 'nothing_to_send' | 'invalid_rule';
  readonly steps: readonly PlannedStep[];
  readonly skipped: ReadonlyArray<{ readonly index: number; readonly channel: PersonalChannel; readonly reason: SkipReason }>;
  readonly problems: readonly PlanProblem[];
  readonly ruleErrors: readonly RuleError[];
}

/** Open product question Q-30, passed explicitly. */
export interface ShiftAndQuietPolicy {
  /** Does only_on_shift also mute critical alerts? */
  readonly onlyOnShiftMutesCritical: boolean;
  /** Does only_on_shift mute an alert that names this person directly (policy step target of type user)? */
  readonly onlyOnShiftMutesDirectlyNamed: boolean;
  /** A step that falls into quiet hours: dropped or sent when they end. */
  readonly quietHoursAction: 'drop' | 'postpone';
}

export interface PersonalInput {
  readonly rules: readonly UserRule[];
  readonly severity: RuleSeverity;
  readonly atMs: number;
  readonly timeZone: string;
  readonly onShift: boolean;
  /** The person is a direct target of the policy step, not found through the schedule. */
  readonly directlyNamed: boolean;
  readonly contacts: readonly UserContact[];
  readonly policy: ShiftAndQuietPolicy;
  readonly limits: RuleLimits;
}

const empty = (status: PersonalPlan['status'], extra: Partial<PersonalPlan> = {}): PersonalPlan => ({
  status, steps: [], skipped: [], problems: [], ruleErrors: [], ...extra,
});

/**
 * What the user's own rules do with one event: the sequence of channels with delays.
 * Critical passes quiet hours. Contacts that are missing or unverified are skipped. A channel that appears twice
 * stays twice (a reminder is a legitimate rule). A bad time zone never throws: critical is not affected, other
 * severities are treated as "not quiet" and the problem is reported.
 */
export function planPersonalDelivery(input: PersonalInput): PersonalPlan {
  const rule = input.rules.find((r) => r.severity === input.severity);
  if (!rule) return empty('no_rule');
  const ruleErrors = validateUserRule(rule, input.limits);
  if (ruleErrors.length) return empty('invalid_rule', { ruleErrors });
  if (!isValidInstant(input.atMs)) return empty('nothing_to_send', { problems: [{ code: 'plan.invalid_instant' }] });

  const critical = input.severity === 'critical';
  const shiftApplies = rule.onlyOnShift && (!critical || input.policy.onlyOnShiftMutesCritical) && (!input.directlyNamed || input.policy.onlyOnShiftMutesDirectlyNamed);
  if (shiftApplies && !input.onShift) return empty('not_on_shift');

  const problems: PlanProblem[] = [];
  const zoneOk = isValidTimeZone(input.timeZone);
  if (!zoneOk && !critical && rule.quietHours) problems.push({ code: 'plan.invalid_time_zone' });

  const steps: PlannedStep[] = [];
  const skipped: Array<{ index: number; channel: PersonalChannel; reason: SkipReason }> = [];
  rule.steps.forEach((s, index) => {
    const own = input.contacts.filter((c) => c.type === s.channel);
    if (!own.length) return void skipped.push({ index, channel: s.channel, reason: 'no_contact' });
    const verified = own.filter(isVerified);
    if (!verified.length) return void skipped.push({ index, channel: s.channel, reason: 'unverified' });
    let sendAtMs = input.atMs + s.delayS * 1000;
    if (!isValidInstant(sendAtMs)) {
      if (!problems.some((p) => p.code === 'plan.invalid_instant')) problems.push({ code: 'plan.invalid_instant' });
      return;
    }
    let postponed = false;
    if (!critical && rule.quietHours && zoneOk && isQuiet(sendAtMs, rule.quietHours, input.timeZone)) {
      if (input.policy.quietHoursAction === 'drop') return void skipped.push({ index, channel: s.channel, reason: 'quiet_hours' });
      const end = quietHoursEnd(sendAtMs, rule.quietHours, input.timeZone);
      if (end === null || !isValidInstant(end)) return void skipped.push({ index, channel: s.channel, reason: 'quiet_hours' });
      sendAtMs = end;
      postponed = true;
    }
    steps.push({ channel: s.channel, delayS: s.delayS, sendAtMs, postponed, contacts: verified });
  });
  return { status: steps.length ? 'deliver' : 'nothing_to_send', steps, skipped, problems, ruleErrors: [] };
}

/** The personal channels as routing refs (for combineRouting). */
export function personalChannelRefs(plan: PersonalPlan): ChannelRef[] {
  const seen = new Set<PersonalChannel>();
  const out: ChannelRef[] = [];
  for (const s of plan.steps) {
    if (!seen.has(s.channel)) {
      seen.add(s.channel);
      out.push({ type: s.channel });
    }
  }
  return out;
}
