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
  return capCodePoints(line, Number.isInteger(maxLength) && maxLength >= 1 ? maxLength : MAX_SUBJECT_LENGTH);
}

export type AddressCheck = { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: 'empty' | 'too_long' | 'control_char' | 'bad_format' };

const LOCAL_CHAR = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const LETTERS = /^[A-Za-z]{2,63}$/;

/** Decodes the text after `xn--` (RFC 3492). null when it is malformed or holds no non-ASCII character at all. */
export function decodePunycode(text: string): string | null {
  if (text.length > 63) return null;
  const cut = text.lastIndexOf('-');
  if (cut === 0 || !/^[\x21-\x7e]+$/.test(text) || !/^[A-Za-z0-9]+$/.test(text.slice(cut + 1))) return null;
  const out = cut === -1 ? [] : Array.from(text.slice(0, cut), (c) => c.charCodeAt(0));
  let n = 128;
  let pos = 0;
  let bias = 72;
  let i = cut + 1;
  while (i < text.length) {
    const start = pos;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (i === text.length) return null;
      const digit = (parseInt(text.charAt(i), 36) + 26) % 36; // a..z are 0..25, 0..9 are 26..35
      i++;
      pos += digit * w;
      const t = Math.min(Math.max(k - bias, 1), 26);
      if (digit < t) break;
      w *= 36 - t;
    }
    const length = out.length + 1;
    n += Math.floor(pos / length);
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    let delta = Math.floor((pos - start) / (start === 0 ? 700 : 2));
    delta += Math.floor(delta / length);
    let k = 0;
    for (; delta > 455; k += 36) delta = Math.floor(delta / 35);
    bias = k + Math.floor((36 * delta) / (delta + 38));
    pos %= length;
    out.splice(pos, 0, n);
    pos++;
  }
  return String.fromCodePoint(...out);
}

/** A label of letters, digits and hyphens; one that starts with `xn--` (in any case) must be well-formed punycode. */
function labelOk(label: string): boolean {
  return LABEL.test(label) && (!/^xn--/i.test(label) || decodePunycode(label.slice(4)) !== null);
}

/** A TLD is letters (com) or punycode (xn--p1ai). */
function tldOk(label: string): boolean {
  return LETTERS.test(label) || (/^xn--/i.test(label) && labelOk(label));
}

/** Plain `local@domain` only: no display name, comma, angle brackets, quotes or whitespace, no CR/LF. */
export function checkEmailAddress(value: string): AddressCheck {
  if (typeof value !== 'string' || !value) return { ok: false, reason: 'empty' };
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
    !labels.every(labelOk) ||
    !tldOk(labels[labels.length - 1] ?? '');
  return bad ? { ok: false, reason: 'bad_format' } : { ok: true, address: value };
}
