// Personal notification rules of a user (BUSINESS_LOGIC 6, DATA_MODEL user_rules, mockup X1).
import type { ChannelRef } from './routing.ts';
import { isValidInstant, isValidTimeZone, localParts, nextOffsetChange, offsetMs, parseTimeOfDay } from './tz.ts';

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
  | { readonly code: 'rule.malformed' }
  | { readonly code: 'rule.severity.unknown' }
  | { readonly code: 'rule.only_on_shift.invalid' }
  | { readonly code: 'rule.limits.invalid' }
  | { readonly code: 'rule.quiet_hours.malformed' }
  | { readonly code: 'rule.quiet_hours.invalid_time'; readonly field: 'from' | 'to' }
  | { readonly code: 'rule.quiet_hours.empty_window' }
  | { readonly code: 'rule.steps.malformed' }
  | { readonly code: 'rule.steps.empty' }
  | { readonly code: 'rule.steps.too_many' }
  | { readonly code: 'rule.step.malformed'; readonly index: number }
  | { readonly code: 'rule.step.invalid_delay'; readonly index: number }
  | { readonly code: 'rule.step.delay_too_large'; readonly index: number }
  | { readonly code: 'rule.step.unknown_channel'; readonly index: number };

/** Upper bound of RuleLimits.maxSteps: more steps of one rule are never read. */
export const MAX_RULE_STEPS = 100;

export interface RuleLimits {
  /** Longest delay of a step in seconds. The spec gives no number: a parameter. */
  readonly maxDelayS: number;
  /** Most steps in one rule, 1..MAX_RULE_STEPS. The spec gives no number: a parameter. */
  readonly maxSteps: number;
}

/** A value from the database or a setting: every field may be anything. */
type Raw<T> = { readonly [K in keyof T]?: unknown } | null | undefined;

const isPersonalChannel = (v: unknown): v is PersonalChannel => v === 'push' || v === 'telegram' || v === 'email';
const isDelay = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** null: the limits cannot be used. */
function readLimits(limits: Raw<RuleLimits>): RuleLimits | null {
  const maxDelayS = limits?.maxDelayS;
  const maxSteps = limits?.maxSteps;
  if (!isDelay(maxDelayS) || typeof maxSteps !== 'number' || !Number.isInteger(maxSteps)) return null;
  return maxSteps >= 1 && maxSteps <= MAX_RULE_STEPS ? { maxDelayS, maxSteps } : null;
}

interface QuietWindow {
  /** Minutes of the day. */
  readonly from: number;
  readonly to: number;
}

/** The window, or the errors. The caller has ruled out "no quiet hours". */
function readQuiet(quiet: unknown): { readonly window: QuietWindow; readonly errors?: never } | { readonly window: null; readonly errors: RuleError[] } {
  if (!isRecord(quiet)) return { window: null, errors: [{ code: 'rule.quiet_hours.malformed' }] };
  const from = parseTimeOfDay(quiet['from']);
  const to = parseTimeOfDay(quiet['to']);
  if (from && to) {
    const window = { from: from.hour * 60 + from.minute, to: to.hour * 60 + to.minute };
    return window.from === window.to ? { window: null, errors: [{ code: 'rule.quiet_hours.empty_window' }] } : { window };
  }
  const errors: RuleError[] = [];
  if (!from) errors.push({ code: 'rule.quiet_hours.invalid_time', field: 'from' });
  if (!to) errors.push({ code: 'rule.quiet_hours.invalid_time', field: 'to' });
  return { window: null, errors };
}

interface ReadRule {
  readonly steps: ReadonlyArray<{ readonly index: number; readonly channel: PersonalChannel; readonly delayS: number }>;
  readonly badSteps: ReadonlyArray<{ readonly index: number; readonly channel: PersonalChannel | null }>;
  readonly quiet: QuietWindow | null;
  readonly onlyOnShift: boolean;
  readonly errors: readonly RuleError[];
}

/** Everything that can be used from a rule and every error of the rest. Steps beyond MAX_RULE_STEPS are not read. */
function readRule(rule: unknown, rawLimits: Raw<RuleLimits>): ReadRule {
  if (!isRecord(rule)) return { steps: [], badSteps: [], quiet: null, onlyOnShift: false, errors: [{ code: 'rule.malformed' }] };
  const errors: RuleError[] = [];
  const limits = readLimits(rawLimits);
  if (!limits) errors.push({ code: 'rule.limits.invalid' });
  if (rule['severity'] !== 'warning' && rule['severity'] !== 'critical') errors.push({ code: 'rule.severity.unknown' });
  if (typeof rule['onlyOnShift'] !== 'boolean') errors.push({ code: 'rule.only_on_shift.invalid' });

  const all = rule['steps'];
  if (!isList(all)) errors.push({ code: 'rule.steps.malformed' });
  else if (!all.length) errors.push({ code: 'rule.steps.empty' });
  else if (all.length > (limits?.maxSteps ?? MAX_RULE_STEPS)) errors.push({ code: 'rule.steps.too_many' });

  const steps: Array<{ index: number; channel: PersonalChannel; delayS: number }> = [];
  const badSteps: Array<{ index: number; channel: PersonalChannel | null }> = [];
  (isList(all) ? all.slice(0, MAX_RULE_STEPS) : []).forEach((s, index) => {
    if (!isRecord(s)) {
      errors.push({ code: 'rule.step.malformed', index });
      badSteps.push({ index, channel: null });
      return;
    }
    const channel = isPersonalChannel(s['channel']) ? s['channel'] : null;
    const delayS = isDelay(s['delayS']) ? s['delayS'] : null;
    const tooLarge = delayS !== null && limits !== null && delayS > limits.maxDelayS;
    if (delayS === null) errors.push({ code: 'rule.step.invalid_delay', index });
    if (tooLarge) errors.push({ code: 'rule.step.delay_too_large', index });
    if (channel === null) errors.push({ code: 'rule.step.unknown_channel', index });
    if (delayS === null || tooLarge || channel === null) badSteps.push({ index, channel });
    else steps.push({ index, channel, delayS });
  });

  const q = rule['quietHours'];
  const quiet = q === null || q === undefined ? null : readQuiet(q);
  if (quiet?.errors) errors.push(...quiet.errors);
  return { steps, badSteps, quiet: quiet?.window ?? null, onlyOnShift: rule['onlyOnShift'] === true, errors };
}

/** Strict check before saving. Delivery uses whatever is valid in a rule (planPersonalDelivery). */
export function validateUserRule(rule: UserRule, limits: RuleLimits): RuleError[] {
  return [...readRule(rule, limits).errors];
}

function inWindow(atMs: number, w: QuietWindow, timeZone: string): boolean {
  const p = localParts(atMs, timeZone);
  const now = p.hour * 60 + p.minute;
  return w.from < w.to ? now >= w.from && now < w.to : now >= w.from || now < w.to;
}

/**
 * Is the instant inside quiet hours of the zone? The window may cross midnight (22:00-08:00).
 * It is judged by the wall clock of the zone, so DST shifts move it with the clock.
 * An invalid window (bad time, from == to) is never quiet: validateUserRule reports it.
 * Throws RangeError for an unknown time zone or an instant out of range.
 */
export function isQuiet(atMs: number, quiet: QuietHours, timeZone: string): boolean {
  const { window } = readQuiet(quiet);
  return inWindow(atMs, window ?? { from: 0, to: 0 }, timeZone) && window !== null;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
/** More clock changes than this inside one quiet window do not exist. */
const MAX_OFFSET_CHANGES = 4;

function windowEnd(atMs: number, w: QuietWindow, timeZone: string): number | null {
  if (!inWindow(atMs, w, timeZone)) return null;
  let t = atMs;
  for (let i = 0; i <= MAX_OFFSET_CHANGES; i++) {
    if (!isValidInstant(t + DAY)) return null;
    const wall = t + offsetMs(t, timeZone);
    // time left on the wall clock until the end of the window, if the offset does not change on the way
    const left = (((w.to * MINUTE - wall) % DAY) + DAY) % DAY;
    const change = nextOffsetChange(t, t + left, timeZone);
    if (change === null) return t + left;
    if (!inWindow(change, w, timeZone)) return change;
    t = change;
  }
  return null;
}

/**
 * The real end of quiet hours: the first instant after atMs that is not quiet, whether the wall clock reaches the end or
 * jumps over it. null when atMs is not quiet (also for an invalid window) or the end is outside the range of instants.
 * Throws RangeError for an unknown time zone or an instant out of range, like isQuiet.
 */
export function quietHoursEnd(atMs: number, quiet: QuietHours, timeZone: string): number | null {
  const { window } = readQuiet(quiet);
  return window ? windowEnd(atMs, window, timeZone) : null;
}

export type SkipReason = 'no_contact' | 'unverified' | 'quiet_hours' | 'invalid_step' | 'collapsed';

export interface PlannedStep {
  /**
   * The position of the step in the rule (0-based), not in `steps`: it stays the same when an earlier step is left out (no contact,
   * collapsed), so a step planned again later is still recognised as the same step.
   */
  readonly index: number;
  readonly channel: PersonalChannel;
  readonly delayS: number;
  /** When the message is due; for a postponed step after quiet hours. null: the time of the event is unknown, send at once. */
  readonly sendAtMs: number | null;
  readonly postponed: boolean;
  /** Verified contacts of the channel: where to send. */
  readonly contacts: readonly UserContact[];
}

export type PlanProblemCode =
  | 'plan.invalid_time_zone'
  | 'plan.invalid_instant'
  | 'plan.invalid_policy'
  | 'plan.invalid_shift_state'
  | 'plan.duplicate_rules'
  | 'plan.quiet_end_unknown';

export interface PlanProblem {
  readonly code: PlanProblemCode;
}

export interface PersonalPlan {
  /** invalid_rule: there is a rule, but not one valid step in it. */
  readonly status: 'deliver' | 'no_rule' | 'not_on_shift' | 'nothing_to_send' | 'invalid_rule';
  readonly steps: readonly PlannedStep[];
  readonly skipped: ReadonlyArray<{ readonly index: number; readonly channel: PersonalChannel | null; readonly reason: SkipReason }>;
  readonly problems: readonly PlanProblem[];
  /** Errors of the rule that was used. They do not stop its valid steps. */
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
  /**
   * Steps postponed to the same end of quiet hours: `spread` keeps the distances between them (the first one at the end),
   * `collapse` sends all of them at the end, every channel once.
   */
  readonly postponedSteps: 'spread' | 'collapse';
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
 * Nothing in the data stops an alert: only the bad step is left out, bad quiet hours are ignored, a bad time zone, time or
 * policy value means "not quiet" and "not muted", and all of it is reported. Critical passes quiet hours and always gets
 * every valid step that has a verified contact. A channel that appears twice stays twice (a reminder is a legitimate rule).
 */
export function planPersonalDelivery(input: PersonalInput): PersonalPlan {
  const { severity, atMs, timeZone } = input;
  const policy: Raw<ShiftAndQuietPolicy> = input.policy;
  const found = new Set<PlanProblemCode>();
  const problems = (): PlanProblem[] => [...found].map((code) => ({ code }));
  const isOwn = (r: unknown): boolean => isRecord(r) && r['severity'] === severity;
  const rules = (isList(input.rules) ? input.rules : []).filter(isOwn).map((r) => readRule(r, input.limits));
  const rule = rules.find((r) => r.steps.length > 0) ?? rules[0];
  if (!rule) return empty('no_rule');
  if (rules.length > 1) found.add('plan.duplicate_rules');
  const { errors: ruleErrors } = rule;
  const skipped: Array<{ index: number; channel: PersonalChannel | null; reason: SkipReason }> = [];
  for (const s of rule.badSteps) skipped.push({ ...s, reason: 'invalid_step' });
  if (!rule.steps.length) return empty('invalid_rule', { ruleErrors, skipped, problems: problems() });

  const critical = severity === 'critical';
  const flags = [policy?.onlyOnShiftMutesCritical, policy?.onlyOnShiftMutesDirectlyNamed];
  if (flags.some((f) => typeof f !== 'boolean')) found.add('plan.invalid_policy');
  if (typeof input.onShift !== 'boolean' || typeof input.directlyNamed !== 'boolean') found.add('plan.invalid_shift_state');
  // only an explicit true mutes, and only an explicit false is "off shift" or "not named"
  const muted =
    rule.onlyOnShift &&
    input.onShift === false &&
    (!critical || policy?.onlyOnShiftMutesCritical === true) &&
    (input.directlyNamed === false || policy?.onlyOnShiftMutesDirectlyNamed === true);
  if (muted) return empty('not_on_shift', { ruleErrors, skipped, problems: problems() });

  const action = policy?.quietHoursAction;
  let window = critical ? null : rule.quiet;
  if (window && !isValidTimeZone(timeZone)) {
    found.add('plan.invalid_time_zone');
    window = null;
  }
  if (window && action !== 'drop' && action !== 'postpone') {
    found.add('plan.invalid_policy');
    window = null;
  }
  const collapse = policy?.postponedSteps === 'collapse';
  if (window && action === 'postpone' && !collapse && policy?.postponedSteps !== 'spread') found.add('plan.invalid_policy');

  const contacts = (isList(input.contacts) ? input.contacts : []).filter(
    (c): c is UserContact => isRecord(c) && isPersonalChannel(c['type']) && typeof c['value'] === 'string' && c['value'] !== '',
  );
  const planned: Array<{ readonly index: number; readonly own: number; readonly end: number | null; readonly step: PlannedStep }> = [];
  for (const { index, channel, delayS } of rule.steps) {
    const ofChannel = contacts.filter((c) => c.type === channel);
    const verified = ofChannel.filter(isVerified);
    if (!verified.length) {
      skipped.push({ index, channel, reason: ofChannel.length ? 'unverified' : 'no_contact' });
      continue;
    }
    const own = typeof atMs === 'number' ? Math.round(atMs + delayS * 1000) : Number.NaN;
    const ownOk = isValidInstant(own);
    if (!ownOk) found.add('plan.invalid_instant');
    let end: number | null = null;
    if (window && ownOk && inWindow(own, window, timeZone)) {
      if (action === 'drop') {
        skipped.push({ index, channel, reason: 'quiet_hours' });
        continue;
      }
      end = windowEnd(own, window, timeZone);
      if (end === null) found.add('plan.quiet_end_unknown');
    }
    const step = { index, channel, delayS, sendAtMs: end ?? (ownOk ? own : null), postponed: end !== null, contacts: verified };
    planned.push({ index, own, end, step });
  }

  const steps: PlannedStep[] = [];
  const collapsed = new Set<string>();
  for (const { index, own, end, step } of planned) {
    if (end === null || !window) {
      steps.push(step);
    } else if (collapse) {
      const k = `${end}:${step.channel}`;
      if (collapsed.has(k)) skipped.push({ index, channel: step.channel, reason: 'collapsed' });
      else steps.push(step);
      collapsed.add(k);
    } else {
      const first = Math.min(...planned.filter((s) => s.end === end).map((s) => s.own));
      const at = end + (own - first);
      // the distance may reach into the next quiet window, or past the last instant there is
      steps.push({ ...step, sendAtMs: isValidInstant(at) ? (windowEnd(at, window, timeZone) ?? at) : end });
    }
  }
  skipped.sort((a, b) => a.index - b.index);
  return { status: steps.length ? 'deliver' : 'nothing_to_send', steps, skipped, problems: problems(), ruleErrors };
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
