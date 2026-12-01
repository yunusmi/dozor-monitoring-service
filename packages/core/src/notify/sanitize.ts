// Characters that must never reach a message or a header: NUL, C0/C1 controls, lone surrogates and bidi controls
// (they let a value reorder the text around it).
const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

/** Removes unsafe characters; tab and LF are kept only when keepTabAndLf is set. */
export function stripUnsafe(text: string, keepTabAndLf: boolean): string {
  return text.replace(UNSAFE, (c) => (keepTabAndLf && (c === '\t' || c === '\n') ? c : ''));
}

/** Cuts to `max` code points (an ellipsis counts), never inside a surrogate pair. */
export function capCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
