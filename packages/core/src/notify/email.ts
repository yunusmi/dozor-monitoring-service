// Email header safety: user-controlled text (a check title) must never inject headers.

export const MAX_SUBJECT_LENGTH = 200;

/**
 * Subject as a single safe line: CR, LF and other control characters become spaces, runs of whitespace collapse,
 * the length is capped (by code points). The mail layer encodes non-ASCII text.
 */
export function safeSubject(subject: string, maxLength: number = MAX_SUBJECT_LENGTH): string {
  const line = subject.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  return chars.length > maxLength ? `${chars.slice(0, Math.max(0, maxLength - 1)).join('')}…` : line;
}

export type AddressCheck = { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: 'empty' | 'too_long' | 'control_char' | 'bad_format' };

/** Plain `local@domain` only: no display name, comma, angle brackets, quotes or whitespace, no CR/LF. */
export function checkEmailAddress(value: string): AddressCheck {
  if (!value) return { ok: false, reason: 'empty' };
  if (value.length > 254) return { ok: false, reason: 'too_long' };
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return { ok: false, reason: 'control_char' };
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value)) {
    return { ok: false, reason: 'bad_format' };
  }
  return { ok: true, address: value };
}
