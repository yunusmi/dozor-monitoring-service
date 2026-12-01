// Daily digest (BUSINESS_LOGIC 6, API /digest {enabled, time, timezone, sections[]}).
import { addDays, localParts, parseTimeOfDay, zonedToUtc } from './tz.ts';

export const DIGEST_SECTIONS = ['services', 'infrastructure', 'resources', 'ssl', 'alerts'] as const;
export type DigestSection = (typeof DIGEST_SECTIONS)[number];

const DAY = 86_400_000;

/** The slot of a given local date: the wall time `time` in the zone (DST aware). */
function slotOn(date: { year: number; month: number; day: number }, time: string, timeZone: string): number | null {
  const t = parseTimeOfDay(time);
  return t ? zonedToUtc(date, t.hour, t.minute, timeZone) : null;
}

/**
 * First slot strictly after `afterMs`: daily at local HH:MM. In a DST gap the slot moves to the first valid
 * time after the gap; in a DST overlap it is the first occurrence. null for an invalid time. Unknown zone throws RangeError.
 */
export function nextDigestAt(afterMs: number, time: string, timeZone: string): number | null {
  const p = localParts(afterMs, timeZone);
  const today = { year: p.year, month: p.month, day: p.day };
  for (let i = -1; i <= 2; i++) {
    const s = slotOn(addDays(today, i), time, timeZone);
    if (s === null) return null;
    if (s > afterMs) return s;
  }
  return null;
}

export type DigestDue = { readonly due: false } | { readonly due: true; readonly slotAtMs: number };

/**
 * Is a digest due now? `sinceMs` is the last send or the moment the digest was enabled, so enabling it
 * at 10:00 does not send the 09:00 slot of the same day. Only the latest missed slot is reported (one digest, not a burst).
 */
export function digestDue(nowMs: number, sinceMs: number, time: string, timeZone: string): DigestDue {
  const next = nextDigestAt(sinceMs, time, timeZone);
  if (next === null || next > nowMs) return { due: false };
  // walk to the last slot <= now
  let slot = next;
  for (let guard = 0; guard < 400; guard++) {
    const n = nextDigestAt(slot, time, timeZone);
    if (n === null || n > nowMs) break;
    slot = n;
  }
  return { due: true, slotAtMs: slot };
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
