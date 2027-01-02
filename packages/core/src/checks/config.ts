import type { Issue, Validation } from './types.ts';
import { validationOf } from './types.ts';
import type { HttpExpect, HttpRules } from './http.ts';
import { MAX_JSON_PATH_LENGTH, parseJsonPath } from './json-path.ts';
import type { DstPolicy } from './cron.ts';
import { assertTime } from './heartbeat.ts';
import { canEverFire, firesInZone, isDstPolicy, isValidTimeZone, parseCron } from './cron.ts';

export const MIN_INTERVAL_S = 30;
export const MAX_PATH_LENGTH = 2048;

// Configs are runtime data from JSON: fields, and the object itself, may be missing or of another type.
const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): boolean =>
  v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

export function validateHttpPath(path: string): Validation {
  const issues: Issue[] = [];
  if (typeof path !== 'string' || !path.startsWith('/')) {
    issues.push({ key: 'checks.config.path_must_start_with_slash', params: {} });
    return validationOf(issues);
  }
  // "//host" is read as a protocol-relative URL
  if (path.startsWith('//')) issues.push({ key: 'checks.config.path_double_slash', params: {} });
  if (path.length > MAX_PATH_LENGTH) issues.push({ key: 'checks.config.path_too_long', params: { max: MAX_PATH_LENGTH } });
  // backslash: "/\host" is read as "//host" by browsers and many HTTP clients; controls and whitespace split headers
  if (/[\s\u0000-\u001f\u007f-\u009f\\#]/.test(path)) issues.push({ key: 'checks.config.path_bad_characters', params: {} });
  return validationOf(issues);
}

// Heartbeat checks run by cron, so their interval is not validated here.
export function validateInterval(intervalS: number): Validation {
  if (!isInt(intervalS) || intervalS < MIN_INTERVAL_S) {
    return validationOf([{ key: 'checks.config.interval_too_short', params: { min: MIN_INTERVAL_S, value: Number.isFinite(intervalS) ? intervalS : null } }]);
  }
  return { ok: true };
}

// Open product question Q-36: the bounds are not in the spec, so there is no default.
export interface TimeoutBounds {
  readonly minMs: number;
  // timeout may take at most this part of the interval (0 < fraction <= 1)
  readonly maxIntervalFraction: number;
}

export function validateTimeout(timeoutMs: number, intervalS: number, bounds: TimeoutBounds): Validation {
  if (!Number.isFinite(bounds.minMs) || !(bounds.maxIntervalFraction > 0 && bounds.maxIntervalFraction <= 1)) {
    throw new RangeError('invalid timeout bounds');
  }
  if (!validateInterval(intervalS).ok) {
    return validationOf([{ key: 'checks.config.interval_too_short', params: { min: MIN_INTERVAL_S, value: Number.isFinite(intervalS) ? intervalS : null } }]);
  }
  const maxMs = Math.floor(intervalS * 1000 * bounds.maxIntervalFraction);
  if (!isInt(timeoutMs) || timeoutMs < bounds.minMs || timeoutMs > maxMs) {
    return validationOf([
      { key: 'checks.config.timeout_out_of_bounds', params: { value: Number.isFinite(timeoutMs) ? timeoutMs : null, minMs: bounds.minMs, maxMs } },
    ]);
  }
  return { ok: true };
}

const shownPath = (path: unknown): string | null => (typeof path === 'string' ? path.slice(0, MAX_JSON_PATH_LENGTH) : null);

export function validateHttpExpect(expect: HttpExpect, rules: HttpRules): Validation {
  const issues: Issue[] = [];
  if (!isObject(expect)) return validationOf([{ key: 'checks.config.expect_invalid', params: {} }]);
  const s: unknown = expect.status;
  const okCode = (n: unknown): boolean => isInt(n) && n >= 100 && n <= 599;
  let statusOk: boolean;
  if (okCode(s)) statusOk = true;
  else if (rules.statusForms === 'single') statusOk = false;
  else if (typeof s === 'string') statusOk = /^[1-5]xx$/.test(s);
  else statusOk = Array.isArray(s) && s.length > 0 && s.every(okCode);
  if (!statusOk) issues.push({ key: 'checks.config.expect_status_invalid', params: {} });
  const numeric = expect.gte !== undefined || expect.lte !== undefined;
  if (numeric) {
    if (expect.json_path === undefined) issues.push({ key: 'checks.config.bounds_without_json_path', params: {} });
    if (expect.equals !== undefined) issues.push({ key: 'checks.config.bounds_with_equals', params: {} });
    if ((expect.gte !== undefined && (!Number.isFinite(expect.gte) || Math.abs(expect.gte) > 1e15)) || (expect.lte !== undefined && (!Number.isFinite(expect.lte) || Math.abs(expect.lte) > 1e15))
      || (expect.gte !== undefined && expect.lte !== undefined && expect.gte > expect.lte)) {
      issues.push({ key: 'checks.config.bounds_invalid', params: {} });
    }
  }
  if (expect.json_path !== undefined) {
    if (typeof expect.json_path !== 'string' || parseJsonPath(expect.json_path) === null) {
      issues.push({ key: 'checks.config.json_path_invalid', params: { path: shownPath(expect.json_path) } });
    } else if (!numeric && expect.equals === undefined && rules.jsonPathWithoutEquals === 'reject') {
      issues.push({ key: 'checks.config.equals_required', params: {} });
    }
  } else if (expect.equals !== undefined) {
    issues.push({ key: 'checks.config.equals_without_json_path', params: {} });
  }
  if (expect.equals !== undefined && !isScalar(expect.equals)) issues.push({ key: 'checks.config.equals_invalid', params: {} });
  if (expect.max_ms !== undefined && (!isInt(expect.max_ms) || expect.max_ms <= 0)) {
    issues.push({ key: 'checks.config.max_ms_invalid', params: { value: Number.isFinite(expect.max_ms) ? expect.max_ms : null } });
  }
  return validationOf(issues);
}

export interface HeartbeatConfig {
  readonly cron: string;
  readonly tz: string;
  readonly grace_min: number;
}

// `dst` is the policy of this schedule (Q-35), `nowMs` the current time: a schedule that will not fire any more in its
// zone under its policy would never alert, so it is rejected.
export function validateHeartbeatConfig(config: HeartbeatConfig, dst: DstPolicy, nowMs: number): Validation {
  assertTime('nowMs', nowMs);
  if (!isObject(config)) return validationOf([{ key: 'checks.config.heartbeat_invalid', params: {} }]);
  const issues: Issue[] = [];
  const tzOk = isValidTimeZone(config.tz);
  const dstOk = isDstPolicy(dst);
  const parsed = parseCron(config.cron);
  if (!parsed.ok) issues.push(parsed.error);
  else if (!canEverFire(parsed.schedule) || (tzOk && dstOk && !firesInZone(parsed.schedule, config.tz, nowMs, dst))) issues.push({ key: 'checks.cron.never_fires', params: { value: config.cron } });
  if (!tzOk) issues.push({ key: 'checks.config.time_zone_invalid', params: { tz: typeof config.tz === 'string' ? config.tz.slice(0, 64) : null } });
  if (!dstOk) issues.push({ key: 'checks.config.dst_policy_invalid', params: {} });
  if (!isInt(config.grace_min) || config.grace_min < 0) {
    issues.push({ key: 'checks.config.grace_invalid', params: { value: Number.isFinite(config.grace_min) ? config.grace_min : null } });
  }
  return validationOf(issues);
}
