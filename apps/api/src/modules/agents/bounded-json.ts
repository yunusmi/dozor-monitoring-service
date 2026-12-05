// The JSON parser of the agent gateway: messages of agents are read with it and never with JSON.parse (T-018, T-071 review).
//
// JSON.parse puts every key and short strings into the string table of V8. V8 hashes a string that looks like an array index ("123")
// by its number, without the seed of the process, and a string of 16,384 characters or more by its length alone: such strings collide,
// the table degrades, and the entries stay until a full collection, so they add up over the messages of every agent of every company.
// This parser therefore
// - never makes a property of a key made of digits only (it is dropped and counted, the rest of the message stays) and never one longer
//   than `maxKeyLength` (far below 16,384);
// - builds values with String.prototype.slice and concatenation, which V8 does not put into the string table, and bounds every string
//   below 16,384 characters;
// - counts nodes, depth, keys per object and items per array, and refuses `__proto__` (dropped) and a key seen twice (the message).
// The text itself is bounded by the caller (maxChars) before anything is read. One pass, recursion bounded by maxDepth.

export interface JsonBounds {
  readonly maxChars: number;
  readonly maxDepth: number;
  /** Values of every kind together. */
  readonly maxNodes: number;
  readonly maxKeysPerObject: number;
  readonly maxItemsPerArray: number;
  readonly maxKeyLength: number;
  /** Below 16,384: a longer string would be hashed by its length if anything ever hashed it. */
  readonly maxStringLength: number;
}

export type JsonRefusal =
  | 'too_large'
  | 'too_deep'
  | 'too_many_nodes'
  | 'too_many_keys'
  | 'too_many_items'
  | 'key_too_long'
  | 'duplicate_key'
  | 'string_too_long'
  | 'syntax';

export type JsonParse =
  | { readonly ok: true; readonly value: unknown; readonly droppedKeys: number }
  | { readonly ok: false; readonly reason: JsonRefusal };

/** A key that V8 would hash without the seed (an array or integer index) is made of digits only. */
const DIGITS_ONLY = /^\d+$/;

class Refused extends Error {
  readonly reason: JsonRefusal;
  constructor(reason: JsonRefusal) {
    super(reason);
    this.reason = reason;
  }
}

const isWhite = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const HEX4 = /^[0-9A-Fa-f]{4}$/;

/**
 * A copy of `value` that does not keep the text of the whole message alive. V8 makes a slice of 13 characters or more a view of
 * its parent string, so one kept value would pin the whole frame (up to 512 KiB, twice that as UTF-16) for as long as the message
 * waits to be handled. A string of code units below 256 (the usual case: ASCII) goes through latin1, which V8 keeps as a one-byte
 * string (one byte per character, T-070 review 2 m4); any other through UTF-16, which keeps every code unit as it is (also a lone
 * surrogate) as a two-byte string, which is what such a string costs anyway.
 */
export function detached(value: string): string {
  if (value.length < 13) return value;
  return isOneByte(value) ? Buffer.from(value, 'latin1').toString('latin1') : Buffer.from(value, 'utf16le').toString('utf16le');
}

/** Every code unit below 256: latin1 keeps the string exactly. */
export function isOneByte(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) > 0xff) return false;
  return true;
}

class Parser {
  private pos = 0;
  private nodes = 0;
  dropped = 0;

  constructor(
    private readonly text: string,
    private readonly bounds: JsonBounds,
  ) {}

  parse(): unknown {
    const value = this.value(1);
    this.skip();
    if (this.pos !== this.text.length) throw new Refused('syntax');
    return value;
  }

  private skip(): void {
    while (this.pos < this.text.length && isWhite(this.text.charCodeAt(this.pos))) this.pos += 1;
  }

  private value(depth: number): unknown {
    if (depth > this.bounds.maxDepth) throw new Refused('too_deep');
    this.skip();
    this.nodes += 1;
    if (this.nodes > this.bounds.maxNodes) throw new Refused('too_many_nodes');
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b) return this.object(depth);
    if (c === 0x5b) return this.array(depth);
    if (c === 0x22) return this.string(this.bounds.maxStringLength, 'string_too_long');
    if (c === 0x74) return this.word('true', true);
    if (c === 0x66) return this.word('false', false);
    if (c === 0x6e) return this.word('null', null);
    return this.number();
  }

  private word<T>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.pos)) throw new Refused('syntax');
    this.pos += word.length;
    return value;
  }

  private number(): number {
    NUMBER.lastIndex = this.pos;
    const found = NUMBER.exec(this.text);
    if (found === null || found[0].length === 0 || found[0].length > 64) throw new Refused('syntax');
    this.pos += found[0].length;
    const value = Number(found[0]);
    if (!Number.isFinite(value)) throw new Refused('syntax');
    return value;
  }

  private string(max: number, refusal: JsonRefusal): string {
    // at the opening quote
    this.pos += 1;
    let out = '';
    let start = this.pos;
    const { text } = this;
    for (;;) {
      if (this.pos >= text.length) throw new Refused('syntax');
      const c = text.charCodeAt(this.pos);
      if (c === 0x22) {
        out += text.slice(start, this.pos);
        this.pos += 1;
        if (out.length > max) throw new Refused(refusal);
        return detached(out);
      }
      if (c < 0x20) throw new Refused('syntax');
      if (c === 0x5c) {
        out += text.slice(start, this.pos);
        out += this.escape();
        start = this.pos;
      } else {
        this.pos += 1;
      }
      if (out.length + (this.pos - start) > max) throw new Refused(refusal);
    }
  }

  private escape(): string {
    // at the backslash
    const e = this.text.charCodeAt(this.pos + 1);
    this.pos += 2;
    switch (e) {
      case 0x22:
        return '"';
      case 0x5c:
        return '\\';
      case 0x2f:
        return '/';
      case 0x62:
        return '\b';
      case 0x66:
        return '\f';
      case 0x6e:
        return '\n';
      case 0x72:
        return '\r';
      case 0x74:
        return '\t';
      case 0x75: {
        const hex = this.text.slice(this.pos, this.pos + 4);
        if (!HEX4.test(hex)) throw new Refused('syntax');
        this.pos += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        throw new Refused('syntax');
    }
  }

  private object(depth: number): Record<string, unknown> {
    this.pos += 1;
    const result: Record<string, unknown> = {};
    // Keys of this object as read (also dropped ones): a key twice is refused, whatever it is.
    const seen = new Set<string>();
    this.skip();
    if (this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return result;
    }
    for (;;) {
      this.skip();
      if (this.text.charCodeAt(this.pos) !== 0x22) throw new Refused('syntax');
      const key = this.string(this.bounds.maxKeyLength, 'key_too_long');
      // A digits-only key never enters the Set either: hashing it is what must not happen.
      const droppable = key === '' || key === '__proto__' || DIGITS_ONLY.test(key);
      if (!droppable) {
        if (seen.has(key)) throw new Refused('duplicate_key');
        seen.add(key);
        if (seen.size > this.bounds.maxKeysPerObject) throw new Refused('too_many_keys');
      }
      this.skip();
      if (this.text.charCodeAt(this.pos) !== 0x3a) throw new Refused('syntax');
      this.pos += 1;
      const value = this.value(depth + 1);
      if (droppable) {
        this.dropped += 1;
        // dropped keys count against the object too, so that a flood of them is still bounded per object
        if (seen.size + this.dropped > this.bounds.maxKeysPerObject * 4) throw new Refused('too_many_keys');
      } else {
        result[key] = value;
      }
      this.skip();
      const c = this.text.charCodeAt(this.pos);
      this.pos += 1;
      if (c === 0x7d) return result;
      if (c !== 0x2c) throw new Refused('syntax');
    }
  }

  private array(depth: number): unknown[] {
    this.pos += 1;
    const result: unknown[] = [];
    this.skip();
    if (this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return result;
    }
    for (;;) {
      if (result.length >= this.bounds.maxItemsPerArray) throw new Refused('too_many_items');
      result.push(this.value(depth + 1));
      this.skip();
      const c = this.text.charCodeAt(this.pos);
      this.pos += 1;
      if (c === 0x5d) return result;
      if (c !== 0x2c) throw new Refused('syntax');
    }
  }
}

/** Parses `text` within `bounds`; never throws. Keys made of digits only, empty keys and `__proto__` are dropped and counted. */
export function parseBoundedJson(text: string, bounds: JsonBounds): JsonParse {
  if (typeof text !== 'string' || text.length > bounds.maxChars) return { ok: false, reason: 'too_large' };
  const parser = new Parser(text, bounds);
  try {
    const value = parser.parse();
    return { ok: true, value, droppedKeys: parser.dropped };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    // A RangeError of the engine (a string that does not fit) is a message that is too large as well.
    if (error instanceof RangeError) return { ok: false, reason: 'too_large' };
    throw error;
  }
}

/** The protocol's own keys (snake_case identifiers): what the agent's parser accepts in a message of the server (T-071 review 9). */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * True when every key of `value` (at any depth) is an identifier of at most `maxKeyLength` characters and no object has more than
 * `maxKeys` keys: the agent's bounded parser refuses a whole message of the server otherwise (apps/agent/src/protocol/bounded-json.ts).
 */
export function hasOnlyIdentifierKeys(value: unknown, maxKeyLength = 64, maxKeys = 64, depth = 0): boolean {
  if (depth > 24) return false;
  if (Array.isArray(value)) return value.every((item) => hasOnlyIdentifierKeys(item, maxKeyLength, maxKeys, depth + 1));
  if (typeof value !== 'object' || value === null) return true;
  const entries = Object.entries(value);
  if (entries.length > maxKeys) return false;
  return entries.every(
    ([key, item]) => key.length <= maxKeyLength && IDENTIFIER.test(key) && key !== '__proto__' && hasOnlyIdentifierKeys(item, maxKeyLength, maxKeys, depth + 1),
  );
}
