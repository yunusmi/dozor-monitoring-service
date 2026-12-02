// Scanning helpers of the text redaction. Every loop pays into the meter, so the cost of a call is bounded by construction.
import { keyRule, type KeyRule } from './keys.ts';
import { REDACTED } from './secret.ts';
import { findStructure, type Structure } from './structure.ts';

/** Half-open range of a text. */
export type Span = readonly [start: number, end: number];

export class BudgetError extends Error {
  override readonly name = 'BudgetError';
}

/** Counts character visits. A text that needs more than its budget is dropped as a whole (fail closed). */
export class Meter {
  steps = 0;
  readonly #budget: number;

  constructor(budget: number) {
    this.#budget = budget;
  }

  tick(steps: number): void {
    // Checked before the work is done: what is refused is not counted as spent.
    if (this.steps + steps > this.#budget) throw new BudgetError('redaction budget exceeded');
    this.steps += steps;
  }
}

/** One text under inspection. */
export class Scan {
  readonly spans: Span[] = [];
  readonly #rules = new Map<string, KeyRule>();
  #structure: Structure | null = null;

  constructor(
    readonly text: string,
    readonly meter: Meter,
    /** The end of the original text is missing. */
    readonly isCut = false,
  ) {}

  add(start: number, end: number): void {
    if (end > start) this.spans.push([start, end]);
  }

  rule(key: string): KeyRule {
    const known = this.#rules.get(key);
    if (known !== undefined) return known;
    this.meter.tick(key.length * 4);
    const rule = keyRule(key);
    if (this.#rules.size < 256) this.#rules.set(key, rule);
    return rule;
  }

  /** Brackets of the text, found once. */
  structure(): Structure {
    this.#structure ??= findStructure(this.text, this.meter);
    return this.#structure;
  }

  match(pattern: RegExp): Iterable<RegExpExecArray> {
    this.meter.tick(this.text.length);
    return this.text.matchAll(pattern);
  }
}

export function isSpace(char: string): boolean {
  return char !== '' && char.trim() === '';
}

export function isBlank(char: string): boolean {
  return char === ' ' || char === '\t';
}

export function isQuote(char: string): boolean {
  return char === '"' || char === "'" || char === '`';
}

function isLineEnd(char: string): boolean {
  return char === '\n' || char === '\r';
}

/** The first position from `from` whose character satisfies `stop`, or the end of the text. */
function seek(scan: Scan, from: number, stop: (char: string) => boolean): number {
  let i = from;
  while (i < scan.text.length && !stop(scan.text.charAt(i))) i += 1;
  scan.meter.tick(i - from + 1);
  return i;
}

export function endOfLine(scan: Scan, from: number): number {
  return seek(scan, from, isLineEnd);
}

export function endOfWord(scan: Scan, from: number): number {
  return seek(scan, from, isSpace);
}

export function skipSpaces(scan: Scan, from: number, acrossLines: boolean): number {
  return seek(scan, from, (char) => !(acrossLines ? isSpace(char) : isBlank(char)));
}

function isKeyChar(char: string): boolean {
  const code = char.charCodeAt(0);
  if (code < 128) {
    return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || char === '_' || char === '-' || char === '.';
  }
  return /[\p{L}\p{N}]/u.test(char);
}

/** The name before a separator: `password`, `"password"`, `\"password\"`, `user[password]`. */
export function keyBefore(scan: Scan, separator: number): string {
  const { text } = scan;
  let end = separator;
  for (let i = 0; i < 8; i += 1) {
    const char = text.charAt(end - 1);
    if (!(isQuote(char) || char === '\\' || char === ']' || char === ')' || isSpace(char))) break;
    end -= 1;
  }
  let start = end;
  while (start > 0 && end - start < 64 && isKeyChar(text.charAt(start - 1))) start -= 1;
  scan.meter.tick(separator - start + 1);
  return text.slice(start, end);
}

/** The end of a quoted string opened at `quote`; `escapes` is the number of backslashes before the opening quote. */
export function endOfQuoted(scan: Scan, quote: number, escapes: number): number {
  const { text } = scan;
  const char = text.charAt(quote);
  let backslashes = 0;
  let i = quote + 1;
  for (; i < text.length; i += 1) {
    const current = text.charAt(i);
    if (current === '\\') {
      backslashes += 1;
      continue;
    }
    if (current === char && backslashes === escapes) {
      // A doubled quote is an escaped quote (SQL, libpq).
      if (text.charAt(i + 1) !== char) break;
      i += 1;
    }
    backslashes = 0;
  }
  scan.meter.tick(i - quote);
  return i < text.length ? i - escapes : text.length;
}

export interface Value {
  readonly start: number;
  /** Set for a quoted string, a nested structure or a YAML block; otherwise the value is a bare word or line. */
  readonly end: number | null;
  readonly quoted: boolean;
}

/** Where the value after a separator starts and, if it has a border of its own, ends. */
export function findValue(scan: Scan, from: number, acrossLines: boolean): Value {
  const { text } = scan;
  let start = skipSpaces(scan, from, acrossLines);
  // The type in front of a value of a PHP dump: `string(5) "value"`.
  const typed = /^(?:string|int|float|bool)\([0-9]{1,10}\)[ \t]{0,4}/.exec(text.slice(start, start + 24));
  if (typed !== null) start += typed[0].length;
  const quote = seek(scan, start, (char) => char !== '\\');
  const char = text.charAt(quote);
  if (isQuote(char)) return { start: quote + 1, end: endOfQuoted(scan, quote, quote - start), quoted: true };
  // The end of a nested structure or a YAML block is not known, everything after it goes.
  const opensStructure = quote === start && char !== '' && '{[|>'.includes(char);
  if (opensStructure && !text.startsWith(REDACTED, start)) return { start, end: text.length, quoted: false };
  return { start, end: null, quoted: false };
}

/** The readable part of a value, for decisions about it; cut to `max` characters. */
export function sampleOf(scan: Scan, value: Value, max: number): string {
  const sample = scan.text.slice(value.start, Math.min(value.start + max, value.end ?? scan.text.length));
  scan.meter.tick(sample.length);
  return value.end === null ? (sample.split(/[\s&,;)}\]<]/, 1)[0] ?? '') : sample;
}

export interface Separator {
  readonly index: number;
  readonly key: string;
  readonly colon: boolean;
  /** Where the value may start. */
  readonly from: number;
}

export function findSeparators(scan: Scan): Separator[] {
  const { text } = scan;
  const found: Separator[] = [];
  scan.meter.tick(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char !== '=' && char !== ':') continue;
    const next = text.charAt(i + 1);
    found.push({ index: i, key: keyBefore(scan, i), colon: char === ':', from: next === '>' || next === '=' ? i + 2 : i + 1 });
  }
  return found;
}
