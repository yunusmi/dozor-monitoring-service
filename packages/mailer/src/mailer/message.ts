import { isPlainAddress } from './address.ts';
import { MailerError } from './errors.ts';

export const MAIL_KINDS = ['auth', 'invite', 'notification'] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

/** Subject length limit in code points (the same limit as `safeSubject` of the core package). */
export const MAX_SUBJECT_CODE_POINTS = 200;
const MAX_MESSAGE_ID_LENGTH = 200;

export interface MailMessage {
  /** Exactly one plain address, see `isPlainAddress`. */
  readonly to: string;
  /** One line; refused (not cleaned) when it breaks the rules of `checkSubject`. */
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  /** `<local@domain>`; the caller keeps it stable per notification, so that a retry after "unknown" is recognisable. */
  readonly messageId: string;
  readonly kind: MailKind;
}

// Bidi controls (ALM, LRM, RLM, LRE..RLO, WJ..PDI incl. isolates), the BOM, zero-width characters and interlinear annotation.
const HIDDEN = /[؜​-‏‪-‮⁠-⁩﻿￹-￻]/u;
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const ENCODED_WORD = /=\?[^?]*\?[A-Za-z]\?[^?]*\?=/;
const MESSAGE_ID = /^<[A-Za-z0-9][A-Za-z0-9._+-]{0,127}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,120}[A-Za-z0-9])?>$/;

/**
 * The reason a subject is refused, or null. Rules, all refusals (nothing is cleaned): a string; not empty, no leading or
 * trailing white space; no control character (CR, LF, NUL, tab, C1), line or paragraph separator; no bidi or zero-width
 * character; no lone surrogate; no RFC 2047 encoded word (`=?utf-8?b?...?=`); at most 200 code points.
 */
export function checkSubject(subject: unknown): string | null {
  if (typeof subject !== 'string') return 'not_a_string';
  if (subject.trim() === '') return 'empty';
  if (subject !== subject.trim()) return 'padded';
  if (CONTROL.test(subject)) return 'control_character';
  if (HIDDEN.test(subject)) return 'bidi_or_hidden_character';
  if (LONE_SURROGATE.test(subject)) return 'malformed_text';
  if (ENCODED_WORD.test(subject)) return 'encoded_word';
  if (Array.from(subject).length > MAX_SUBJECT_CODE_POINTS) return 'too_long';
  return null;
}

function bodyProblem(value: string, maxBytes: number): string | null {
  if (value === '') return 'empty';
  if (value.includes('\u0000')) return 'nul_character';
  if (LONE_SURROGATE.test(value)) return 'malformed_text';
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return 'too_long';
  return null;
}

export interface CheckedMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string | undefined;
  readonly messageId: string;
  readonly kind: MailKind;
}

function refuse(field: string): MailerError {
  return new MailerError('invalid_message', { outcome: 'permanent', stage: 'validate', field });
}

/** Each property is read once; a getter that throws refuses the message. */
function read(input: object, key: string): unknown {
  try {
    return Reflect.get(input, key);
  } catch {
    throw refuse('message');
  }
}

/**
 * Checks a message the caller built. Only the six listed properties are read: a `{ path }` object in place of a body, an
 * `attachments` list or `headers` never reaches the library.
 */
export function checkMessage(input: unknown, maxBodyBytes: number): CheckedMessage {
  if (typeof input !== 'object' || input === null) throw refuse('message');
  const to = read(input, 'to');
  const subject = read(input, 'subject');
  const text = read(input, 'text');
  const html = read(input, 'html');
  const messageId = read(input, 'messageId');
  const kindValue = read(input, 'kind');
  const kind = MAIL_KINDS.find((candidate) => candidate === kindValue);
  if (kind === undefined) throw refuse('kind');
  if (!isPlainAddress(to)) throw refuse('to');
  if (typeof subject !== 'string' || checkSubject(subject) !== null) throw refuse('subject');
  if (typeof messageId !== 'string' || messageId.length > MAX_MESSAGE_ID_LENGTH || !MESSAGE_ID.test(messageId)) throw refuse('messageId');
  if (typeof text !== 'string' || bodyProblem(text, maxBodyBytes) !== null) throw refuse('text');
  if (html !== undefined && (typeof html !== 'string' || bodyProblem(html, maxBodyBytes) !== null)) throw refuse('html');
  return { to, subject, text, html, messageId, kind };
}
