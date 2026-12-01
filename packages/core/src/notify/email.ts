// Email header safety: user-controlled text (a check title) must never inject headers.
import { capCodePoints, stripUnsafe } from './sanitize.ts';

export const MAX_SUBJECT_LENGTH = 200;

/**
 * Subject as a single safe line: every control character (CR, LF, NUL, C1), line and paragraph separator becomes a space,
 * lone surrogates and bidi controls are removed, whitespace collapses, the length is capped (by code points).
 * The mail layer encodes non-ASCII text.
 */
export function safeSubject(subject: string, maxLength: number = MAX_SUBJECT_LENGTH): string {
  const spaced = subject.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
  const line = stripUnsafe(spaced, false).replace(/\s+/g, ' ').trim();
  return capCodePoints(line, maxLength);
}

export type AddressCheck = { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: 'empty' | 'too_long' | 'control_char' | 'bad_format' };

const LOCAL_CHAR = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// a TLD is letters (com) or a punycode label (xn--p1ai)
const TLD = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/;

/** Plain `local@domain` only: no display name, comma, angle brackets, quotes or whitespace, no CR/LF. */
export function checkEmailAddress(value: string): AddressCheck {
  if (!value) return { ok: false, reason: 'empty' };
  if (value.length > 254) return { ok: false, reason: 'too_long' };
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return { ok: false, reason: 'control_char' };
  const at = value.lastIndexOf('@');
  const local = value.slice(0, at);
  const labels = value.slice(at + 1).split('.');
  const bad =
    at < 1 ||
    local.length > 64 ||
    !LOCAL_CHAR.test(local) ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    local.startsWith('-') || // would be read as an option by a mail command
    labels.length < 2 ||
    !labels.slice(0, -1).every((l) => LABEL.test(l)) ||
    !TLD.test(labels[labels.length - 1] ?? '');
  return bad ? { ok: false, reason: 'bad_format' } : { ok: true, address: value };
}
