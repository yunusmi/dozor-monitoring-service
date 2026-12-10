// The digest settings of a company (T-310 digest_settings, written by the API GET/PUT /digest) and the decision whether a digest is sent
// now. Pure. Anything malformed fails CLOSED: the digest is not sent and the field is reported (by name, never by value); nothing is
// guessed (no default time, no default zone, no dropped section).
import { type DigestSection, digestDue, isValidTimeZone, localParts, normalizeDigestSections, parseTimeOfDay } from '@dozor/core/notify';
import type { DigestPolicy } from '../../notifier/digest/params.ts';

export interface DigestSettings {
  readonly time: string;
  readonly timezone: string;
  readonly sections: readonly DigestSection[];
  /** When the digest was last switched on: the slots before it are never sent (core digestDue). */
  readonly enabledAtMs: number;
}

export type SettingsField = 'enabled' | 'send_time' | 'timezone' | 'sections' | 'enabled_at';

export type SettingsRead =
  /** No row (never saved: the API default is off) or switched off. */
  | { readonly state: 'off' }
  | { readonly state: 'on'; readonly settings: DigestSettings }
  | { readonly state: 'invalid'; readonly field: SettingsField };

const MAX_SECTIONS = 20;

/** The row of digest_settings (undefined: none). */
export function readDigestSettings(row: Readonly<Record<string, unknown>> | undefined): SettingsRead {
  if (row === undefined) return { state: 'off' };
  const enabled = row['enabled'];
  if (typeof enabled !== 'boolean') return { state: 'invalid', field: 'enabled' };
  if (!enabled) return { state: 'off' };
  const time = row['send_time'];
  if (typeof time !== 'string' || parseTimeOfDay(time) === null) return { state: 'invalid', field: 'send_time' };
  const timezone = row['timezone'];
  if (typeof timezone !== 'string' || !isValidTimeZone(timezone)) return { state: 'invalid', field: 'timezone' };
  const stored = row['sections'];
  if (!Array.isArray(stored) || stored.length > MAX_SECTIONS || !stored.every((s): s is string => typeof s === 'string')) {
    return { state: 'invalid', field: 'sections' };
  }
  const { sections, unknown } = normalizeDigestSections(stored);
  if (unknown.length > 0) return { state: 'invalid', field: 'sections' };
  const enabledAt = row['enabled_at'];
  // The API writes it whenever it switches the digest on; an enabled digest without it cannot tell which slots are owed.
  if (!(enabledAt instanceof Date) || !Number.isSafeInteger(enabledAt.getTime())) return { state: 'invalid', field: 'enabled_at' };
  return { state: 'on', settings: { time, timezone, sections, enabledAtMs: enabledAt.getTime() } };
}

/** YYYY-MM-DD of `ms` in `timeZone`. */
export function localDate(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export type DigestDecision =
  | { readonly send: true; readonly slotAtMs: number; readonly date: string }
  /** not_due: no slot since it was switched on; late: the slot passed more than maxLateMs ago (a downtime); invalid: core refused. */
  | { readonly send: false; readonly reason: 'not_due' | 'late' | 'invalid' };

/**
 * Whether the digest of the latest slot at or before `nowMs` is owed: the slot is daily at the local time in the zone (core: a time in
 * a DST gap is the first valid time after it, a time in an overlap its first occurrence), after the moment it was switched on, and at
 * most `maxLateMs` ago (exactly that late is still sent). The once-only send of the local date decides whether it was sent already.
 */
export function decideDigest(s: DigestSettings, nowMs: number, policy: Pick<DigestPolicy, 'maxLateMs'>): DigestDecision {
  if (!Number.isSafeInteger(policy.maxLateMs) || policy.maxLateMs < 0) throw new RangeError('maxLateMs must be a whole number >= 0');
  if (!Number.isSafeInteger(nowMs)) return { send: false, reason: 'invalid' };
  const due = digestDue(nowMs, s.enabledAtMs, s.time, s.timezone);
  if (!due.due) return { send: false, reason: due.problem === undefined ? 'not_due' : 'invalid' };
  if (nowMs - due.slotAtMs > policy.maxLateMs) return { send: false, reason: 'late' };
  return { send: true, slotAtMs: due.slotAtMs, date: localDate(due.slotAtMs, s.timezone) };
}
