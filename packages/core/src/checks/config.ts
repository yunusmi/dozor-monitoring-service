import type { Issue, Validation } from './types.ts';
import { validationOf } from './types.ts';
import type { HttpExpect } from './http.ts';
import { parseJsonPath } from './json-path.ts';
import { isValidTimeZone, parseCron } from './cron.ts';

export const MIN_INTERVAL_S = 30;
export const MAX_PATH_LENGTH = 2048;

export function validateHttpPath(path: string): Validation {
  const issues: Issue[] = [];
  if (!path.startsWith('/')) issues.push({ key: 'checks.config.path_must_start_with_slash', params: {} });
  // "//host" would be read as a protocol-relative URL
  else if (path.startsWith('//')) issues.push({ key: 'checks.config.path_double_slash', params: {} });
  if (path.length > MAX_PATH_LENGTH) issues.push({ key: 'checks.config.path_too_long', params: { max: MAX_PATH_LENGTH } });
  if (/[\s\u0000-\u001f\u007f#]/.test(path)) issues.push({ key: 'checks.config.path_bad_characters', params: {} });
  return validationOf(issues);
}

// Heartbeat checks run by cron, so their interval is not validated here.
export function validateInterval(intervalS: number): Validation {
  if (!Number.isInteger(intervalS) || intervalS < MIN_INTERVAL_S) {
    return validationOf([{ key: 'checks.config.interval_too_short', params: { min: MIN_INTERVAL_S, value: intervalS } }]);
  }
  return { ok: true };
}

export interface TimeoutBounds {
  readonly minMs: number;
  // timeout may take at most this part of the interval, so a run ends before the next one starts
  readonly maxIntervalFraction: number;
}

// Not fixed by the spec (only "5 s by default, interval 30 s"); change here or pass your own.
export const DEFAULT_TIMEOUT_BOUNDS: TimeoutBounds = { minMs: 1000, maxIntervalFraction: 0.9 };

export function validateTimeout(
  timeoutMs: number,
  intervalS: number,
  bounds: TimeoutBounds = DEFAULT_TIMEOUT_BOUNDS,
): Validation {
  const maxMs = Math.floor(intervalS * 1000 * bounds.maxIntervalFraction);
  if (!Number.isInteger(timeoutMs) || timeoutMs < bounds.minMs || timeoutMs > maxMs) {
    return validationOf([{ key: 'checks.config.timeout_out_of_bounds', params: { value: timeoutMs, minMs: bounds.minMs, maxMs } }]);
  }
  return { ok: true };
}

export function validateHttpExpect(expect: HttpExpect): Validation {
  const issues: Issue[] = [];
  const s = expect.status;
  const okCode = (n: number): boolean => Number.isInteger(n) && n >= 100 && n <= 599;
  const statusOk =
    typeof s === 'number' ? okCode(s) : typeof s === 'string' ? /^[1-5]xx$/.test(s) : s.length > 0 && s.every(okCode);
  if (!statusOk) issues.push({ key: 'checks.config.expect_status_invalid', params: {} });
  if (expect.json_path !== undefined && parseJsonPath(expect.json_path) === null) {
    issues.push({ key: 'checks.config.json_path_invalid', params: { path: expect.json_path } });
  }
  if (expect.json_path === undefined && expect.equals !== undefined) {
    issues.push({ key: 'checks.config.equals_without_json_path', params: {} });
  }
  if (expect.max_ms !== undefined && (!Number.isInteger(expect.max_ms) || expect.max_ms <= 0)) {
    issues.push({ key: 'checks.config.max_ms_invalid', params: { value: expect.max_ms } });
  }
  return validationOf(issues);
}

export interface HeartbeatConfig {
  readonly cron: string;
  readonly tz: string;
  readonly grace_min: number;
}

export function validateHeartbeatConfig(config: HeartbeatConfig): Validation {
  const issues: Issue[] = [];
  const parsed = parseCron(config.cron);
  if (!parsed.ok) issues.push(parsed.error);
  if (!isValidTimeZone(config.tz)) issues.push({ key: 'checks.config.time_zone_invalid', params: { tz: config.tz } });
  if (!Number.isInteger(config.grace_min) || config.grace_min < 0) {
    issues.push({ key: 'checks.config.grace_invalid', params: { value: config.grace_min } });
  }
  return validationOf(issues);
}
