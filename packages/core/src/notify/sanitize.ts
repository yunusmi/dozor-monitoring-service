// Characters that must never reach a message or a header: NUL, C0/C1 controls, lone surrogates and bidi controls
// (they let a value reorder the text around it).
const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

/** Removes unsafe characters; tab and LF are kept only when keepTabAndLf is set. */
export function stripUnsafe(text: string, keepTabAndLf: boolean): string {
  return text.replace(UNSAFE, (c) => (keepTabAndLf && (c === '\t' || c === '\n') ? c : ''));
}

/** Offset of the first unsafe character (tab and LF are allowed), -1 when there is none. */
export function firstUnsafe(text: string): number {
  for (const m of text.matchAll(UNSAFE)) if (m[0] !== '\t' && m[0] !== '\n') return m.index;
  return -1;
}

// Everything a reader cannot see: spaces, zero-width and other invisible characters, the blank braille pattern (U+2800).
// ONE class for isBlank and stripLeadingBlank. U+2800 is an escape on purpose: a raw invisible character in the source is unreadable.
const BLANK_CLASS = String.raw`\s\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800`;

const BLANK = new RegExp(`^[${BLANK_CLASS}]*$`, 'u');

// A prepended concatenation mark (the Unicode property Prepended_Concatenation_Mark, which JS regular expressions do not have) is
// a format character (Cf) but not invisible: it joins the digits that follow it (the Arabic number sign, the Syriac abbreviation mark).
// Newlines and tabs (CR is dropped earlier by stripUnsafe) are layout the author put there; they stay too.
const KEPT_AT_START = String.raw`\n\t\u0600-\u0605\u06dd\u070f\u0890-\u0891\u08e2\u{110bd}\u{110cd}`;

const LEADING_RUN = new RegExp(`^[${BLANK_CLASS}]+`, 'u');
const NOT_KEPT = new RegExp(`[^${KEPT_AT_START}]`, 'gu');

/** Nothing a reader could see: spaces, zero-width and other invisible characters, the blank braille pattern. */
export function isBlank(text: string): boolean {
  return BLANK.test(text);
}

/** Removes the invisible characters at the start of the text (see isBlank), but keeps newlines, tabs and prepended concatenation marks. */
export function stripLeadingBlank(text: string): string {
  // in the whole leading run only what is not kept goes, so invisible characters after a newline do not survive
  return text.replace(LEADING_RUN, (run) => run.replace(NOT_KEPT, ''));
}

/** Cuts to `max` code points (an ellipsis counts), never inside a surrogate pair. */
export function capCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
