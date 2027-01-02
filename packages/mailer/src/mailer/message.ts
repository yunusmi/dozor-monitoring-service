import { isPlainAddress } from './address.ts';
import { MailerError } from './errors.ts';

export const MAIL_KINDS = ['auth', 'invite', 'notification'] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

/** Subject length limit in code points (the same limit as `safeSubject` of the core package). */
export const MAX_SUBJECT_CODE_POINTS = 200;
const MAX_MESSAGE_ID_LENGTH = 200;
/** At most this many ids in `references`: with the 200 characters of an id the header stays far below the 998 of a line. */
export const MAX_REFERENCES = 4;

export interface MailMessage {
  /** Exactly one plain address, see `isPlainAddress`. */
  readonly to: string;
  /** One line; refused (not cleaned) when it breaks the rules of `checkSubject`. */
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  /** `<local@domain>`; the caller keeps it stable per notification, so that a retry after "unknown" is recognisable. */
  readonly messageId: string;
  /** T-564: the Message-ID this mail follows up (the In-Reply-To header), by the rules of `messageId`; refused, never cleaned. */
  readonly inReplyTo?: string;
  /** T-564: the Message-IDs of the thread, oldest first (the References header): 1..MAX_REFERENCES ids by the rules of `messageId`. */
  readonly references?: readonly string[];
  readonly kind: MailKind;
}

const BIDI = /\p{Bidi_Control}/u;
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const MESSAGE_ID = /^<[A-Za-z0-9][A-Za-z0-9._+-]{0,127}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,120}[A-Za-z0-9])?>$/;

/**
 * The reason a subject is refused, or null. Rules, all refusals (nothing is cleaned): a string; no leading or trailing white
 * space; no control character (CR, LF, NUL, tab, C1), line or paragraph separator; no bidi control; no lone surrogate; at most
 * 200 code points. This is what `safeSubject` of the core package removes and no more, so a subject it made is never refused (an
 * alert would be lost): zero-width characters, encoded-word shapes and the empty subject pass, see `encodeSubject`.
 */
export function checkSubject(subject: unknown): string | null {
  if (typeof subject !== 'string') return 'not_a_string';
  if (subject !== subject.trim()) return 'padded';
  if (CONTROL.test(subject)) return 'control_character';
  if (BIDI.test(subject)) return 'bidi_character';
  if (LONE_SURROGATE.test(subject)) return 'malformed_text';
  if (Array.from(subject).length > MAX_SUBJECT_CODE_POINTS) return 'too_long';
  return null;
}

const PLAIN_SUBJECT = /^[\x20-\x7e]{0,60}$/;
const WORD_BYTES = 39;

/**
 * The value of the Subject header. Only short printable ASCII without `=?` goes as it is. Everything else is encoded as a whole,
 * so that nothing a tenant wrote is read as an encoded word by a mail program: `=?utf-8?q?x?=` arrives as these characters. Each
 * word holds whole characters and at most `WORD_BYTES` bytes, which keeps every line under the 76 columns of RFC 2047.
 */
export function encodeSubject(subject: string): string {
  if (PLAIN_SUBJECT.test(subject) && !subject.includes('=?')) return subject;
  const words: string[] = [];
  let part = '';
  let bytes = 0;
  for (const char of subject) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > WORD_BYTES) {
      words.push(part);
      part = '';
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  words.push(part);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join('\r\n ');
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
  readonly inReplyTo: string | undefined;
  /** Empty when the message has no References header. */
  readonly references: readonly string[];
  readonly kind: MailKind;
}

function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_MESSAGE_ID_LENGTH && MESSAGE_ID.test(value);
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

/** A copy of the ids of `references`, or null when it is not a list of 1..MAX_REFERENCES Message-IDs (an element is read once). */
function referenceList(value: unknown): readonly string[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const length: unknown = value.length;
    if (typeof length !== 'number' || length < 1 || length > MAX_REFERENCES) return null;
    const ids: string[] = [];
    for (let i = 0; i < length; i++) {
      const id: unknown = Reflect.get(value, i);
      if (!isMessageId(id)) return null;
      ids.push(id);
    }
    return ids;
  } catch {
    return null;
  }
}

/**
 * Checks a message the caller built. Only the eight listed properties are read: a `{ path }` object in place of a body, an
 * `attachments` list or `headers` never reaches the library. The thread headers (`inReplyTo`, `references`) take Message-IDs only,
 * so no CR, LF, space or other character outside of one id reaches a header.
 */
export function checkMessage(input: unknown, maxBodyBytes: number): CheckedMessage {
  if (typeof input !== 'object' || input === null) throw refuse('message');
  const to = read(input, 'to');
  const subject = read(input, 'subject');
  const text = read(input, 'text');
  const html = read(input, 'html');
  const messageId = read(input, 'messageId');
  const inReplyTo = read(input, 'inReplyTo');
  const referencesValue = read(input, 'references');
  const kindValue = read(input, 'kind');
  const kind = MAIL_KINDS.find((candidate) => candidate === kindValue);
  if (kind === undefined) throw refuse('kind');
  if (!isPlainAddress(to)) throw refuse('to');
  if (typeof subject !== 'string' || checkSubject(subject) !== null) throw refuse('subject');
  if (!isMessageId(messageId)) throw refuse('messageId');
  if (inReplyTo !== undefined && !isMessageId(inReplyTo)) throw refuse('inReplyTo');
  const references = referencesValue === undefined ? [] : referenceList(referencesValue);
  if (references === null) throw refuse('references');
  if (typeof text !== 'string' || bodyProblem(text, maxBodyBytes) !== null) throw refuse('text');
  if (html !== undefined && (typeof html !== 'string' || bodyProblem(html, maxBodyBytes) !== null)) throw refuse('html');
  return { to, subject, text, html, messageId, inReplyTo, references, kind };
}
