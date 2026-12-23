// Result of one run of a check. `outcome` uses the words of @dozor/core/incidents (RunOutcome).
import type { FailureCode, Params } from './failure.ts';
import { CheckFailure, NOT_ABOUT_TARGET, toFailure } from './failure.ts';

/** `failed`: a condition with one level, the severity is that of the check. */
export type ConditionLevel = 'ok' | 'warning' | 'critical' | 'failed' | 'no_data';

export interface Condition {
  readonly name: string;
  readonly level: ConditionLevel;
  /** Why, for every level except ok. */
  readonly reason: string | null;
  readonly params: Params;
}

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type Payload = { readonly [key: string]: Json };

export type Outcome = 'ok' | 'fail' | 'no_data';

export interface CheckRun<State = null> {
  /** fail: the target is broken; no_data: it is not known (never alerts, see core). The reason is in error or conditions. */
  readonly outcome: Outcome;
  /** The worst level of the conditions; for an error failed or no_data. */
  readonly level: ConditionLevel;
  readonly latencyMs: number;
  readonly error: { readonly code: FailureCode; readonly params: Params } | null;
  readonly conditions: readonly Condition[];
  readonly payload: Payload | null;
  /** To be passed back as `previous` in the next run. null: nothing new, keep the one you have. */
  readonly state: State | null;
}

/** no_data never alerts (core), fail does. */
export type UnknownOutcome = 'fail' | 'no_data';

/**
 * What a denial of the target is: 401, 403 to everything, refused credentials. Owner, 2026-12-23 (Q-59, T-422): a failure
 * that alerts, never no data (an expired token must not go unnoticed). It is not a choice of the caller.
 */
export const DENIED_OUTCOME = 'fail' satisfies UnknownOutcome;

/** Failure codes that are a denial of the whole target (see DENIED_OUTCOME). A 403 to a part is `partlyDenied`. */
export const DENIED_CODES: ReadonlySet<string> = new Set<FailureCode>(['auth_failed', 'forbidden']);

/** Q-59: what it means when a target cannot be judged. Product decisions of the owner: there are no defaults. */
export interface OutcomeRules {
  /**
   * No longer a choice (T-422): a denial always fails, see DENIED_OUTCOME. Kept so that callers that still pass it compile;
   * readOutcomes refuses anything but 'fail'.
   */
  readonly denied?: typeof DENIED_OUTCOME;
  /** A part of what the check needs may not be read (Kubernetes, Kafka). */
  readonly partlyDenied: UnknownOutcome;
  /** The policy of the checker refuses the address; also of brokers a cluster advertises. */
  readonly addressRefused: UnknownOutcome;
  /**
   * A part of the target cannot be reached or understood, or answers with an error, and what is known of the rest is fine.
   * Also for metrics or statuses that are missing in an answer. Everything that is not known for a reason without a rule of
   * its own follows this one, except NEVER_ALERTS.
   */
  readonly partlyUnreachable: UnknownOutcome;
  /** The target is larger than the limits of the checker. */
  readonly overLimit: UnknownOutcome;
  /** A protocol version, SASL mechanism or text the checker does not support. */
  readonly unsupported: UnknownOutcome;
}

/** What a failure code means under the rules; null for codes that are not a matter of rules. */
function ruleOf(code: string, rules: OutcomeRules): UnknownOutcome | null {
  if (code === 'address_refused') return rules.addressRefused;
  if (code === 'too_large') return rules.overLimit;
  if (code === 'unsupported') return rules.unsupported;
  return null;
}

/**
 * The only reasons that are no data for ever, whatever the rules are: the target answered completely, and the answer does not
 * tell. Every other reason has a rule, so a new one is never silent by accident.
 */
export const NEVER_ALERTS: ReadonlySet<string> = new Set([
  // The CPU needs two scrapes of the same counters, one of which is kept by the caller.
  'no_previous_sample',
  'previous_sample_unusable',
  'counter_reset',
  'cpu_set_changed',
  // The exporter says that it could not read a file system: a broken disk, or a mount it has no rights for (Q-59).
  'device_error',
  // Restarts need the window to be observed by runs whose state the caller keeps.
  'history_incomplete',
  // A log that was cut or created again, and a partition the group never committed for (it has a rule: missingOffset).
  'offset_ahead',
  'offset_missing',
]);

/** Level of a condition that could not be judged because of `reason`. */
export function unknownLevel(reason: string, rules: OutcomeRules): 'failed' | 'no_data' {
  let rule = ruleOf(reason, rules) ?? rules.partlyUnreachable;
  if (NEVER_ALERTS.has(reason)) rule = 'no_data';
  else if (reason === 'forbidden' || reason === 'topic_forbidden') rule = rules.partlyDenied;
  // Refused credentials, also of one broker: they are wrong everywhere (T-422).
  else if (reason === 'auth_failed') rule = DENIED_OUTCOME;
  // A list that expires again and again is an answer of the server.
  else if (reason === 'list_expired') rule = 'fail';
  return rule === 'fail' ? 'failed' : 'no_data';
}

/** 2: judges the target; 1: does not, and the rules let it alert; 0: does not, and stays silent. */
function weight(failure: CheckFailure, rules: OutcomeRules): number {
  const { code } = failure;
  const judges = !NOT_ABOUT_TARGET.has(code) && code !== 'unsupported' && !DENIED_CODES.has(code);
  return judges ? 2 : failedRun(failure, 0, rules).outcome === 'fail' ? 1 : 0;
}

/** Two attempts failed: which failure is the answer. The order of the attempts must not decide whether an outage is seen. */
export function graver(a: CheckFailure, b: CheckFailure, rules: OutcomeRules): CheckFailure {
  return weight(b, rules) > weight(a, rules) ? b : a;
}

const RANK: Readonly<Record<ConditionLevel, number>> = { ok: 0, no_data: 1, warning: 2, failed: 3, critical: 4 };

/** The worst level; a known failure wins over missing data. Nothing at all is missing data. */
export function worst(levels: readonly ConditionLevel[]): ConditionLevel {
  let result: ConditionLevel | null = null;
  for (const level of levels) if (result === null || RANK[level] > RANK[result]) result = level;
  return result ?? 'no_data';
}

export function outcomeOf(level: ConditionLevel): Outcome {
  return level === 'ok' || level === 'no_data' ? level : 'fail';
}

const elapsedSince = (startedAt: number): number => Math.max(0, Math.min(600_000, Math.round(performance.now() - startedAt)));

/** `rules`: null as long as the rules themselves are not read (then only the caller can be wrong, which is no_data). */
export function failedRun<State>(error: unknown, startedAt: number, rules: OutcomeRules | null): CheckRun<State> {
  const failure = toFailure(error);
  // A whole run that was denied: 401, 403 to everything that was asked, refused credentials. Always a failure (T-422).
  const rule = DENIED_CODES.has(failure.code) ? DENIED_OUTCOME : rules === null ? null : ruleOf(failure.code, rules);
  const noData = rule === null ? failure.isNoData : rule === 'no_data';
  return {
    outcome: noData ? 'no_data' : 'fail',
    level: noData ? 'no_data' : 'failed',
    latencyMs: elapsedSince(startedAt),
    error: { code: failure.code, params: failure.params },
    conditions: [],
    payload: null,
    state: null,
  };
}

export function finishedRun<State>(
  conditions: readonly Condition[],
  payload: Payload,
  startedAt: number,
  state: State | null,
): CheckRun<State> {
  const level = worst(conditions.map((c) => c.level));
  return { outcome: outcomeOf(level), level, latencyMs: elapsedSince(startedAt), error: null, conditions, payload, state };
}

export function condition(name: string, level: ConditionLevel, reason: string | null = null, params: Params = {}): Condition {
  if (level !== 'ok' && reason === null) throw new CheckFailure('internal_error');
  return { name, level, reason: level === 'ok' ? null : reason, params };
}

/**
 * A name written by the target, for the payload: at most `max` characters of `pattern`, otherwise null. A text that
 * contains one of the secrets of the run is dropped as well (a server can reflect what it was sent).
 */
export function safeName(value: string, pattern: RegExp, max: number, secrets: readonly string[]): string | null {
  if (value.length === 0 || value.length > max || !pattern.test(value)) return null;
  return secrets.some((s) => s.length > 0 && value.includes(s)) ? null : value;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An option of the caller that has no default: anything outside the list is refused. */
export function oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): T {
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new CheckFailure('options_invalid', { field });
  return found;
}

export function intOption(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new CheckFailure('options_invalid', { field });
  return value;
}

export const unknownOutcome = (field: string, value: unknown): UnknownOutcome => oneOf(field, value, ['fail', 'no_data']);

export function readOutcomes(raw: unknown): OutcomeRules {
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'outcomes' });
  // Absent, or the one value it can have: a caller that asks for no_data is refused, not silently overruled.
  if (raw.denied !== undefined) oneOf('denied', raw.denied, [DENIED_OUTCOME]);
  return {
    denied: DENIED_OUTCOME,
    partlyDenied: unknownOutcome('partlyDenied', raw.partlyDenied),
    addressRefused: unknownOutcome('addressRefused', raw.addressRefused),
    partlyUnreachable: unknownOutcome('partlyUnreachable', raw.partlyUnreachable),
    overLimit: unknownOutcome('overLimit', raw.overLimit),
    unsupported: unknownOutcome('unsupported', raw.unsupported),
  };
}
