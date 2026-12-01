// Personal notification rules of a user (BUSINESS_LOGIC 6, DATA_MODEL user_rules, mockup X1).
import type { ChannelRef } from './routing.ts';
import { addDays, isValidTimeZone, localParts, parseTimeOfDay, zonedToUtc } from './tz.ts';

export type PersonalChannel = 'push' | 'telegram' | 'email';
export type RuleSeverity = 'warning' | 'critical';

export interface QuietHours {
  /** "HH:MM" in the time zone of the user. */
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

export type RuleError =
  | { readonly code: 'rule.quiet_hours.invalid_time'; readonly field: 'from' | 'to' }
  | { readonly code: 'rule.quiet_hours.empty_window' }
  | { readonly code: 'rule.step.invalid_delay'; readonly index: number }
  | { readonly code: 'rule.step.unknown_channel'; readonly index: number };

const PERSONAL: readonly string[] = ['push', 'telegram', 'email'];

export function validateUserRule(rule: UserRule): RuleError[] {
  const errors: RuleError[] = [];
  rule.steps.forEach((s, index) => {
    if (!Number.isFinite(s.delayS) || s.delayS < 0) errors.push({ code: 'rule.step.invalid_delay', index });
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
 * An invalid window (bad time, from == to) is never quiet. Throws RangeError for an unknown time zone.
 */
export function isQuiet(atMs: number, quiet: QuietHours, timeZone: string): boolean {
  const f = parseTimeOfDay(quiet.from);
  const t = parseTimeOfDay(quiet.to);
  const p = localParts(atMs, timeZone);
  if (!f || !t) return false;
  const now = p.hour * 60 + p.minute;
  const from = f.hour * 60 + f.minute;
  const to = t.hour * 60 + t.minute;
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** The next instant after atMs at which the quiet window ends, or null for an invalid window. */
export function quietHoursEnd(atMs: number, quiet: QuietHours, timeZone: string): number | null {
  const t = parseTimeOfDay(quiet.to);
  if (!t) return null;
  const p = localParts(atMs, timeZone);
  const today = { year: p.year, month: p.month, day: p.day };
  for (const d of [today, addDays(today, 1), addDays(today, 2)]) {
    const end = zonedToUtc(d, t.hour, t.minute, timeZone);
    if (end > atMs) return end;
  }
  return null;
}

export type SkipReason = 'no_contact' | 'unverified' | 'quiet_hours';

export interface PlannedStep {
  readonly channel: PersonalChannel;
  readonly delayS: number;
  readonly sendAtMs: number;
}

export interface PersonalPlan {
  readonly status: 'deliver' | 'no_rule' | 'not_on_shift' | 'nothing_to_send';
  readonly steps: readonly PlannedStep[];
  readonly skipped: ReadonlyArray<{ readonly channel: PersonalChannel; readonly reason: SkipReason }>;
}

export interface PersonalInput {
  readonly rules: readonly UserRule[];
  readonly severity: RuleSeverity;
  readonly atMs: number;
  readonly timeZone: string;
  readonly onShift: boolean;
  readonly contacts: readonly UserContact[];
}

/**
 * What the user's own rules do with one event: the sequence of channels with delays.
 * Quiet hours silence non-critical steps judged at the moment each step would be sent; critical passes.
 * only_on_shift applies to every severity. Contacts that are missing or unverified are skipped.
 */
export function planPersonalDelivery(input: PersonalInput): PersonalPlan {
  const rule = input.rules.find((r) => r.severity === input.severity);
  if (!rule) return { status: 'no_rule', steps: [], skipped: [] };
  if (rule.onlyOnShift && !input.onShift) return { status: 'not_on_shift', steps: [], skipped: [] };
  if (rule.quietHours && !isValidTimeZone(input.timeZone)) throw new RangeError('unknown time zone');

  const steps: PlannedStep[] = [];
  const skipped: Array<{ channel: PersonalChannel; reason: SkipReason }> = [];
  const used = new Set<PersonalChannel>();
  for (const s of rule.steps) {
    if (used.has(s.channel)) continue;
    used.add(s.channel);
    const contacts = input.contacts.filter((c) => c.type === s.channel);
    if (!contacts.length) {
      skipped.push({ channel: s.channel, reason: 'no_contact' });
      continue;
    }
    if (!contacts.some((c) => c.verifiedAtMs !== null)) {
      skipped.push({ channel: s.channel, reason: 'unverified' });
      continue;
    }
    const sendAtMs = input.atMs + s.delayS * 1000;
    if (input.severity !== 'critical' && rule.quietHours && isQuiet(sendAtMs, rule.quietHours, input.timeZone)) {
      skipped.push({ channel: s.channel, reason: 'quiet_hours' });
      continue;
    }
    steps.push({ channel: s.channel, delayS: s.delayS, sendAtMs });
  }
  return { status: steps.length ? 'deliver' : 'nothing_to_send', steps, skipped };
}

/** The personal channels as routing refs (for combineRouting). */
export function personalChannelRefs(plan: PersonalPlan): ChannelRef[] {
  return plan.steps.map((s) => ({ type: s.channel }));
}
