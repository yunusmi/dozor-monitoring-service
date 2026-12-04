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

/** Nothing a reader could see: spaces, zero-width and other invisible characters, the blank braille pattern. */
export function isBlank(text: string): boolean {
  return /^[\s\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u.test(text);
}

/** Removes the invisible characters at the start of the text (see isBlank). */
export function stripLeadingBlank(text: string): string {
  return text.replace(/^[\s\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}⠀]+/u, '');
}

/** Cuts to `max` code points (an ellipsis counts), never inside a surrogate pair. */
export function capCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
