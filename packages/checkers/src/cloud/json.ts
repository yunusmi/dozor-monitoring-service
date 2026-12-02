// JSON of a monitored service, which may be hostile. JSON.parse cannot be interrupted, and its cost does not follow from the
// size alone: V8 internalises keys and short strings, a string that looks like an integer is hashed without the seed of the
// process, and a string of 16,384 characters or more is hashed by its length only. A server can therefore send strings that
// all collide, and they stay in the string table until a full collection, so answers that are small one by one add up.
//
// Hence one linear pass over the bytes before the parser: it bounds the strings, the depth and the bare tokens, and puts a
// fixed text in front of every string. No string looks like an integer any more and none is long enough to be hashed by its
// length, so every one gets the seeded hash. The condition of the check is then answered from the marked document; only the
// value it compares is turned back into its own text. (packages/checkers/src/rabbitmq/bounded-json.ts uses the same idea.)
import { type JsonBody, parseJsonPath } from '@dozor/core/checks';

export const TEXT_MARK = 'dozor-json: ';
const MARK = Buffer.from(TEXT_MARK, 'latin1');
// bytes between the quotes: with the mark a string stays far below 16,384 characters
export const MAX_STRING_BYTES = 16_000;
export const MAX_STRINGS = 100_000;
export const MAX_DEPTH = 512;
// numbers and literals; the longest correct number is far shorter
const MAX_BARE_TOKEN = 400;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const OPEN_ARRAY = 0x5b;
const CLOSE_OBJECT = 0x7d;
const CLOSE_ARRAY = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;

const isBlank = (byte: number): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

// The marked text, or null when the bounds are exceeded. One pass, no recursion.
export function markJson(body: Buffer): Buffer | null {
  const start = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0;
  let strings = 0;
  for (let at = start; at < body.length; at += 1) if (body[at] === QUOTE) strings += 1;
  // an upper bound: escaped quotes are counted too, the exact count follows
  if (strings > MAX_STRINGS * 2) return null;
  const out = Buffer.allocUnsafe(body.length + Math.ceil(strings / 2 + 1) * MARK.length);
  let length = 0;
  let copied = start;
  let found = 0;
  let depth = 0;
  let bare = 0;
  for (let at = start; at < body.length; at += 1) {
    const byte = body[at] ?? 0;
    if (byte === QUOTE) {
      bare = 0;
      found += 1;
      if (found > MAX_STRINGS) return null;
      length += body.copy(out, length, copied, at + 1);
      length += MARK.copy(out, length);
      copied = at + 1;
      at += 1;
      while (at < body.length && body[at] !== QUOTE) at += body[at] === BACKSLASH ? 2 : 1;
      if (at >= body.length || at - copied > MAX_STRING_BYTES) return null;
      continue;
    }
    if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      depth += 1;
      if (depth > MAX_DEPTH) return null;
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      depth -= 1;
      if (depth < 0) return null;
    } else if (byte !== COLON && byte !== COMMA && !isBlank(byte)) {
      bare += 1;
      if (bare > MAX_BARE_TOKEN) return null;
      continue;
    }
    bare = 0;
  }
  length += body.copy(out, length, copied);
  return out.subarray(0, length);
}

export type MarkedJson = { readonly valid: true; readonly value: unknown } | { readonly valid: false };

export function parseMarkedJson(body: Buffer): MarkedJson {
  const marked = markJson(body);
  if (marked === null) return { valid: false };
  try {
    const value: unknown = JSON.parse(marked.toString('utf8'));
    return { valid: true, value };
  } catch (error) {
    // RangeError: nested too deeply for the parser
    if (error instanceof SyntaxError || error instanceof RangeError) return { valid: false };
    throw error;
  }
}

const own = (container: object, key: string | number): { readonly found: boolean; readonly value: unknown } => {
  const descriptor = Object.getOwnPropertyDescriptor(container, key);
  return descriptor !== undefined && 'value' in descriptor ? { found: true, value: descriptor.value } : { found: false, value: undefined };
};

// A text of the document, or a container that core only describes ("[object]", "[array of n]") and never compares.
function unmarked(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith(TEXT_MARK) ? value.slice(TEXT_MARK.length) : value;
  if (Array.isArray(value)) return new Array<unknown>(value.length);
  return typeof value === 'object' && value !== null ? {} : value;
}

// The smallest document in which `path` leads to `value`, built from the names of the path (the check's own text, not the
// server's). Core evaluates the condition on it exactly as on the whole answer.
function documentFor(segments: readonly (string | number)[], value: unknown): unknown {
  let document = value;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i] ?? '';
    const container: object = typeof segment === 'number' ? [] : (Object.create(null) as object);
    Object.defineProperty(container, segment, { value: document, enumerable: true, writable: true, configurable: true });
    document = container;
  }
  return document;
}

// What core needs to judge `json_path`: the answer reduced to the one value the path points at.
export function bodyForPath(json: MarkedJson, path: string): JsonBody {
  if (!json.valid) return { valid: false };
  const segments = parseJsonPath(path);
  // an invalid path is reported by core; the document does not matter then
  if (segments === null) return { valid: true, value: null };
  let current: unknown = json.value;
  for (const segment of segments) {
    const container = typeof current === 'object' && current !== null ? current : null;
    const step =
      typeof segment === 'number'
        ? Array.isArray(container) && segment < container.length
          ? own(container, segment)
          : { found: false, value: undefined }
        : container !== null && !Array.isArray(container)
          ? own(container, `${TEXT_MARK}${segment}`)
          : { found: false, value: undefined };
    // a missing member: a document without it
    if (!step.found) return { valid: true, value: Object.create(null) as unknown };
    current = step.value;
  }
  return { valid: true, value: documentFor(segments, unmarked(current)) };
}
