import { CheckFailure } from '../node/shared/failure.ts';

export const LIMITS = {
  values: 300_000,
  depth: 100,
  /** Of one key. V8 hashes texts of 16,384 characters and more by their length alone; the longest keys of Kubernetes have a few hundred. */
  key: 8192,
} as const;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;
const isBlank = (c: number | undefined): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** Longer digit strings are hashed with the seed of the process like any other text. */
const MAX_NUMERIC = 16;
/** The first digit becomes one of these: names and ids of Kubernetes never start with an upper-case letter. */
const FIRST_LETTER = 0x41;

/** A digit string written with escapes (backslash, u, 0031), which no server does. */
const ESCAPED_DIGIT = /^(?:\d|\\u003\d)+$/;
const MAX_ESCAPED = MAX_NUMERIC * 6;

/**
 * A text of the document as it was sent. A real text of one capital letter A-J and up to 15 digits cannot be told apart from
 * a text of digits: `"B23"` and `"123"` are parsed to the same text, and this gives `123` for both. Names, uids and continue
 * tokens of Kubernetes do not look like that. If they did: two uids `123` and `B23` would be a `duplicate` (a failure, not a
 * silent one), a token `B23` would be sent back as `123` (the server refuses it), a name would be shown changed, and of the
 * keys `"0"` and `"A"` of one object the later one would stay (no key that is read looks like that).
 */
export function textOf(parsed: string): string {
  return /^[A-J]\d{0,15}$/.test(parsed) ? String(parsed.charCodeAt(0) - FIRST_LETTER) + parsed.slice(1) : parsed;
}

/** The answer begins like the list that was asked for. Only then can its size be a limit of the checker. */
export function beginsLikeList(body: Buffer, kind: string): boolean {
  const start = body.toString('latin1', 0, 512);
  return /^\s*\{/.test(start) && new RegExp(`"kind":\\s*"${kind}"`).test(start);
}

/**
 * JSON.parse of an answer whose size is bounded already.
 *
 * 1. Values and depth are counted first: 8 MiB of `[[],[],...` would become hundreds of megabytes of objects.
 * 2. JSON.parse puts short strings and keys into the string table, and V8 (Node 22.12) does not seed the hash of strings
 *    that look like an array index: 60,000 chosen ones block the process for seconds. They also stay in the table until the
 *    next full collection, so a limit for one answer would not help against many small answers. So the first digit of every
 *    string of digits only is replaced by a letter, in place and one to one, before V8 sees it: not one of them reaches
 *    the table as a number, and everything else is hashed with the seed of the process. `textOf` is the way back.
 * 3. Keys are bounded in length for the same reason. Long values are not: they are never put into the table.
 *
 * `body` is changed.
 */
export function parseJson(body: Buffer, kind: string): unknown {
  const expected = beginsLikeList(body, kind);
  const bad = (): CheckFailure => new CheckFailure('bad_response', { what: 'json' });
  let depth = 0;
  let values = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === QUOTE) {
      const start = i + 1;
      let digits = true;
      for (i = start; i < body.length && body[i] !== QUOTE; i += 1) {
        if (!isDigit(body[i])) digits = false;
        if (body[i] === BACKSLASH) i += 1;
      }
      const size = i - start;
      if (digits && size > 0 && size <= MAX_NUMERIC) body[start] = (body[start] ?? 0) - 0x30 + FIRST_LETTER;
      else if (!digits && size <= MAX_ESCAPED && (isDigit(body[start]) || body[start] === BACKSLASH) && ESCAPED_DIGIT.test(body.toString('latin1', start, i))) {
        throw bad();
      }
      if (size > LIMITS.key) {
        let after = i + 1;
        while (isBlank(body[after])) after += 1;
        if (body[after] === 0x3a) throw bad();
      }
    } else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      values += 1;
    } else if (c === 0x7d || c === 0x5d) {
      depth -= 1;
    } else if (c === 0x2c) {
      values += 1;
    }
    if (depth > LIMITS.depth) throw bad();
    if (values > LIMITS.values) throw expected ? new CheckFailure('too_large', { what: 'json' }) : bad();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw bad();
  }
}
