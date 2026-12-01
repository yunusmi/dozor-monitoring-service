// Daily digest (BUSINESS_LOGIC 6, API /digest {enabled, time, timezone, sections[]}).
import { addDays, isValidInstant, isValidTimeZone, localParts, parseTimeOfDay, zonedToUtc } from './tz.ts';

export const DIGEST_SECTIONS = ['services', 'infrastructure', 'resources', 'ssl', 'alerts'] as const;
export type DigestSection = (typeof DIGEST_SECTIONS)[number];

const DAY = 86_400_000;

export type DigestSettingsError = 'digest.invalid_time' | 'digest.invalid_time_zone';

/** Check of the settings before saving: a bad time is reported, never "silently never". */
export function validateDigestSettings(time: unknown, timeZone: unknown): DigestSettingsError[] {
  const errors: DigestSettingsError[] = [];
  if (!parseTimeOfDay(time)) errors.push('digest.invalid_time');
  if (!isValidTimeZone(timeZone)) errors.push('digest.invalid_time_zone');
  return errors;
}

/** Slots of the local dates around the instant, ascending. null when the settings or the instant are invalid. */
function slotsAround(atMs: number, time: string, timeZone: string, from: number, to: number): number[] | null {
  const t = parseTimeOfDay(time);
  if (!t || !isValidTimeZone(timeZone) || !isValidInstant(atMs) || !isValidInstant(atMs - 3 * DAY) || !isValidInstant(atMs + 3 * DAY)) return null;
  const p = localParts(atMs, timeZone);
  const today = { year: p.year, month: p.month, day: p.day };
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(zonedToUtc(addDays(today, i), t.hour, t.minute, timeZone));
  return out.sort((a, b) => a - b);
}

/**
 * First slot strictly after `afterMs`: daily at local HH:MM. In a DST gap the slot is the first valid time
 * after the gap (02:30 -> 03:00); in a DST overlap it is the first occurrence. null for invalid input.
 */
export function nextDigestAt(afterMs: number, time: string, timeZone: string): number | null {
  const slots = slotsAround(afterMs, time, timeZone, -1, 2);
  return slots?.find((s) => s > afterMs) ?? null;
}

/** Latest slot at or before `atMs`; null for invalid input. */
export function latestDigestAtOrBefore(atMs: number, time: string, timeZone: string): number | null {
  const slots = slotsAround(atMs, time, timeZone, -2, 1);
  if (!slots) return null;
  return [...slots].reverse().find((s) => s <= atMs) ?? null;
}

export type DigestDue =
  | { readonly due: false; readonly problem?: 'invalid_settings' }
  | { readonly due: true; readonly slotAtMs: number };

/**
 * Is a digest due now? `sinceMs` is the last send or the moment the digest was enabled, so enabling it
 * at 10:00 does not send the 09:00 slot of the same day. The latest slot is computed backwards from now, so a long
 * downtime costs nothing and yields one digest, not a burst.
 */
export function digestDue(nowMs: number, sinceMs: number, time: string, timeZone: string): DigestDue {
  if (!isValidInstant(sinceMs)) return { due: false, problem: 'invalid_settings' };
  const slot = latestDigestAtOrBefore(nowMs, time, timeZone);
  if (slot === null) return { due: false, problem: 'invalid_settings' };
  return slot > sinceMs ? { due: true, slotAtMs: slot } : { due: false };
}

/** Requested sections in canonical order without duplicates; unknown names are reported, not dropped silently. */
export function normalizeDigestSections(requested: readonly string[]): { sections: DigestSection[]; unknown: string[] } {
  const wanted = new Set(requested);
  return {
    sections: DIGEST_SECTIONS.filter((s) => wanted.has(s)),
    unknown: [...wanted].filter((s) => !(DIGEST_SECTIONS as readonly string[]).includes(s)),
  };
}

/** The "alerts for 24 hours" window of a digest sent at the slot. */
export function digestWindow(slotAtMs: number): { fromMs: number; toMs: number } {
  return { fromMs: slotAtMs - DAY, toMs: slotAtMs };
}
