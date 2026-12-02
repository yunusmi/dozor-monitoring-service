// A JSON parser for messages of the server, bounded in every dimension.
//
// JSON.parse puts short strings and every key into the string table of V8, and V8 hashes strings that look like an array
// index ("123") by their number and strings of 16,384 characters and more by their length alone: such strings collide, the
// table degrades, and the entries stay until a full collection, so they add up over many messages. This parser therefore
// - never creates keys that look like an index or are long: a key is a short identifier (the protocol has no other keys),
//   anything else ends the parse;
// - makes values with String.prototype.slice and string building, which V8 does not put into the string table;
// - counts nodes, depth, keys and the length of every string, and refuses `__proto__` and duplicate keys.
// The text itself is bounded by the caller (maxChars) before anything is read.

export interface JsonBounds {
  /** Characters of the whole text. */
  readonly maxChars: number;
  readonly maxDepth: number;
  /** Values of every kind together. */
  readonly maxNodes: number;
  readonly maxKeysPerObject: number;
  readonly maxItemsPerArray: number;
  readonly maxKeyLength: number;
  readonly maxStringLength: number;
}

export type JsonParse = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: JsonRefusal };

export type JsonRefusal = 'too_large' | 'too_deep' | 'too_many_nodes' | 'too_many_keys' | 'too_many_items' | 'key_refused' | 'string_too_long' | 'syntax';

/** A key: an identifier of the protocol. No key of this form is an array index, and none is long. */
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

class Refused extends Error {
  readonly reason: JsonRefusal;
  constructor(reason: JsonRefusal) {
    super(reason);
    this.reason = reason;
  }
}

const isWhite = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

class Parser {
  private pos = 0;
  private nodes = 0;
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

  private count(): void {
    this.nodes += 1;
    if (this.nodes > this.bounds.maxNodes) throw new Refused('too_many_nodes');
  }

  private value(depth: number): unknown {
    if (depth > this.bounds.maxDepth) throw new Refused('too_deep');
    this.skip();
    this.count();
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b) return this.object(depth);
    if (c === 0x5b) return this.array(depth);
    if (c === 0x22) return this.string(this.bounds.maxStringLength);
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
    const match = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    match.lastIndex = this.pos;
    const found = match.exec(this.text);
    if (found === null || found[0].length === 0 || found[0].length > 64) throw new Refused('syntax');
    this.pos += found[0].length;
    const value = Number(found[0]);
    if (!Number.isFinite(value)) throw new Refused('syntax');
    return value;
  }

  private string(max: number): string {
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
        if (out.length > max) throw new Refused('string_too_long');
        return out;
      }
      if (c < 0x20) throw new Refused('syntax');
      if (c === 0x5c) {
        out += text.slice(start, this.pos);
        out += this.escape();
        start = this.pos;
      } else {
        this.pos += 1;
      }
      if (out.length + (this.pos - start) > max) throw new Refused('string_too_long');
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
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new Refused('syntax');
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
    const seen = new Set<string>();
    this.skip();
    if (this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return result;
    }
    for (;;) {
      this.skip();
      if (this.text.charCodeAt(this.pos) !== 0x22) throw new Refused('syntax');
      const key = this.string(this.bounds.maxKeyLength);
      if (!KEY.test(key) || key === '__proto__' || seen.has(key)) throw new Refused('key_refused');
      seen.add(key);
      if (seen.size > this.bounds.maxKeysPerObject) throw new Refused('too_many_keys');
      this.skip();
      if (this.text.charCodeAt(this.pos) !== 0x3a) throw new Refused('syntax');
      this.pos += 1;
      result[key] = this.value(depth + 1);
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

/** Parses `text` within `bounds`; never throws. */
export function parseBoundedJson(text: string, bounds: JsonBounds): JsonParse {
  if (typeof text !== 'string' || text.length > bounds.maxChars) return { ok: false, reason: 'too_large' };
  try {
    return { ok: true, value: new Parser(text, bounds).parse() };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    // a RangeError of the engine (out of memory for a string) is a message that is too large as well
    return { ok: false, reason: 'too_large' };
  }
}
