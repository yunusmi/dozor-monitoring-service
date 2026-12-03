/**
 * Free text typed by a person (a note, a status-page message, a title) must not carry control or invisible characters: they break
 * layouts, hide text and spoof what a colleague reads. Line breaks and tabs are allowed in the multi-line fields only.
 */
export function isForbiddenCodePoint(cp: number, allowLineBreaks: boolean): boolean {
  if (cp === 0x0a || cp === 0x09) return !allowLineBreaks;
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  // zero width and directional marks, line and paragraph separators, directional embeddings and isolates, the byte order mark
  if (cp >= 0x200b && cp <= 0x200f) return true;
  if (cp === 0x2028 || cp === 0x2029) return true;
  if (cp >= 0x202a && cp <= 0x202e) return true;
  if (cp >= 0x2060 && cp <= 0x206f) return true;
  return cp === 0xfeff;
}

export function hasForbiddenCharacters(value: string, allowLineBreaks: boolean): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isForbiddenCodePoint(cp, allowLineBreaks)) return true;
  }
  return false;
}

/** Normalises line endings to LF before sending. */
export const toLf = (value: string): string => value.replace(/\r\n?/g, '\n');

/** Text that came from the server and is shown: control characters are dropped so a hostile event cannot hide or reorder text. */
export function cleanForDisplay(value: string, max = 2000): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0x0a || !isForbiddenCodePoint(cp, true)) out += ch;
    if (out.length >= max) break;
  }
  return out;
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `m:ss`, or `h:mm:ss` from an hour on; never negative. */
export function clockText(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

/** Whole seconds from `now` (ms) to an ISO time; null for a time that does not parse. */
export function secondsUntil(iso: string, now: number): number | null {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.ceil((at - now) / 1000);
}

export type DurationParts = { readonly days: number; readonly hours: number; readonly minutes: number; readonly seconds: number };

export function durationParts(ms: number): DurationParts {
  const total = Math.max(0, Math.floor(ms / 1000));
  return { days: Math.floor(total / 86_400), hours: Math.floor((total % 86_400) / 3600), minutes: Math.floor((total % 3600) / 60), seconds: total % 60 };
}
