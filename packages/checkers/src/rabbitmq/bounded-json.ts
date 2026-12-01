// JSON of a server that may be hostile. JSON.parse cannot be interrupted, and its cost does not follow from the size alone: V8
// internalises every key and every string of up to 9 characters, and the hash of a string that looks like an integer has no
// seed, so a server can choose strings that all collide (256 KiB of them stop the process for a second). The strings stay in the
// table of V8 until the next full collection, so answers that are small one by one add up as well.
//
// A string of 16384 characters or more is not hashed at all: its hash is its length, so long keys collide as well, marked or not.
//
// Therefore one linear pass over the bytes comes first. It refuses more strings, values, objects, arrays, depth, or longer strings
// and bare tokens than a correct answer can have, and it puts a fixed text in front of every string: none of them looks like an integer any
// more, values are too long to be internalised, and keys are hashed with the secret seed of the process.

export interface JsonBounds {
  readonly strings: number;
  // Commas: one for every further member or element.
  readonly values: number;
  readonly objects: number;
  readonly arrays: number;
  readonly depth: number;
}

// Longer than the 9 characters V8 internalises, and not a digit at the front.
export const TEXT_MARK = 'json-text: ';
const MARK = Buffer.from(TEXT_MARK, 'latin1');
// Numbers and literals: the longest correct one is a counter of 16 digits.
const MAX_BARE_TOKEN = 32;
// Bytes between the quotes. The longest correct string is a queue name: 255 characters, 1530 bytes when all of them are escaped.
export const MAX_STRING_BYTES = 4096;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

export type JsonFailure = 'too_large' | 'invalid';
export type JsonResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly why: JsonFailure };

function isBlank(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

// The marked text, or why there is none. One pass, no recursion, no allocation per token.
function mark(body: Buffer, bounds: JsonBounds): Buffer | JsonFailure {
  const out = Buffer.alloc(body.length + bounds.strings * MARK.length);
  let length = 0;
  let copied = 0;
  let strings = 0;
  let values = 0;
  let objects = 0;
  let arrays = 0;
  let depth = 0;
  let bare = 0;
  for (let at = 0; at < body.length; at += 1) {
    const byte = body[at] ?? 0;
    if (byte === QUOTE) {
      bare = 0;
      strings += 1;
      if (strings > bounds.strings) return 'too_large';
      // everything up to and with the opening quote, then the mark
      length += body.copy(out, length, copied, at + 1);
      length += MARK.copy(out, length);
      copied = at + 1;
      at += 1;
      while (at < body.length && body[at] !== QUOTE) at += body[at] === BACKSLASH ? 2 : 1;
      if (at >= body.length || at - copied > MAX_STRING_BYTES) return 'invalid';
      continue;
    }
    if (byte === COMMA) {
      values += 1;
      if (values > bounds.values) return 'too_large';
    } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      if (byte === OPEN_OBJECT) objects += 1;
      else arrays += 1;
      depth += 1;
      // a broker with more queues than expected has more objects, never more lists or levels
      if (arrays > bounds.arrays || depth > bounds.depth) return 'invalid';
      if (objects > bounds.objects) return 'too_large';
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      depth -= 1;
      if (depth < 0) return 'invalid';
    } else if (byte !== COLON && !isBlank(byte)) {
      bare += 1;
      if (bare > MAX_BARE_TOKEN) return 'invalid';
      continue;
    }
    bare = 0;
  }
  length += body.copy(out, length, copied);
  return out.subarray(0, length);
}

export function parseBoundedJson(body: Buffer, bounds: JsonBounds): JsonResult {
  const marked = mark(body, bounds);
  if (typeof marked === 'string') return { ok: false, why: marked };
  try {
    const value: unknown = JSON.parse(marked.toString('utf8'));
    return { ok: true, value };
  } catch {
    return { ok: false, why: 'invalid' };
  }
}

// An own member of a parsed object. `present` tells a member that is null from one that is not there.
export function member(value: unknown, key: string): { readonly present: boolean; readonly value: unknown } {
  const marked = `${TEXT_MARK}${key}`;
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, marked)) return { present: false, value: undefined };
  return { present: true, value: Reflect.get(value, marked) };
}

// The text of a parsed string, undefined when the value is no string.
export function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith(TEXT_MARK) ? value.slice(TEXT_MARK.length) : undefined;
}
