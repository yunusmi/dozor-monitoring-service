// Result of one run of a check. `outcome` uses the words of @dozor/core/incidents (RunOutcome).
import type { FailureCode, Params } from './failure.ts';
import { CheckFailure, toFailure } from './failure.ts';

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

/** Q-59: what a target that answers 401 or 403 to everything means. There is no default. */
export type DeniedOutcome = 'fail' | 'no_data';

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

export function failedRun<State>(error: unknown, startedAt: number, onDenied: DeniedOutcome): CheckRun<State> {
  const failure = toFailure(error);
  const denied = failure.code === 'auth_failed' || failure.code === 'forbidden';
  const noData = denied ? onDenied === 'no_data' : failure.isNoData;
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
