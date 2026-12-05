// The bounded JSON reader of an export: an uploaded file or an answer fetched from a running system. Untrusted text, so:
//  - the length is bounded first; one linear pass then bounds the nesting, the number of values, the length of each string and the
//    number of short integer-like strings (the HashDoS input of Q-38) BEFORE JSON.parse sees the text;
//  - the parsed value is copied into plain data with own properties only, without `__proto__`, `constructor` and `prototype` keys,
//    and every reader below looks at own properties only (Object.hasOwn): nothing of an export can reach a prototype;
//  - no message says anything about the content: a FormatError carries a fixed text (JSON.parse's own message quotes the input).
// YAML is not read: no YAML parser is a dependency of the API (docs/DEPENDENCIES.md), and none may be added in T-084.
import type { ParseLimits } from './limits.ts';

export type Json = null | boolean | number | string | readonly Json[] | JsonRecord;
export interface JsonRecord {
  readonly [key: string]: Json;
}

export type FormatProblem =
  | 'too_large'
  | 'not_json'
  | 'yaml'
  | 'too_deep'
  | 'too_many_values'
  | 'string_too_long'
  | 'numeric_strings'
  | 'wrong_source'
  | 'too_many_objects';

const MESSAGES: Readonly<Record<FormatProblem, string>> = {
  too_large: 'the export is too large',
  not_json: 'the export is not valid JSON',
  yaml: 'only JSON exports are read; YAML is not supported yet',
  too_deep: 'the export is nested too deeply',
  too_many_values: 'the export has too many values',
  string_too_long: 'the export has a text that is too long',
  numeric_strings: 'the export has too many number-like texts',
  wrong_source: 'the export is not one this source makes',
  too_many_objects: 'the export has too many objects to import at once',
};

/** A refused export. The message is one of a fixed set: never a part of the input. */
export class FormatError extends Error {
  override readonly name = 'FormatError';
  readonly problem: FormatProblem;

  constructor(problem: FormatProblem, message: string = MESSAGES[problem]) {
    super(message);
    this.problem = problem;
  }
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
/** A short integer-like string after its escapes are decoded. */
const NUMERIC = /^-?\d{1,20}$/;
/** Raw characters of the longest string that can still decode to 21 characters (`\uXXXX` each). */
const MAX_NUMERIC_RAW = 21 * 6;
/** Keys that are never copied: they name prototypes in JavaScript, and no export of a supported source uses them. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function decoded(text: string, start: number, end: number, escaped: boolean): string | null {
  if (!escaped) return text.slice(start, end);
  try {
    const value: unknown = JSON.parse(text.slice(start - 1, end + 1));
    return typeof value === 'string' ? value : null;
  } catch {
    return null; // JSON.parse refuses the whole text later
  }
}

/** One pass, constant work per character. Says nothing about the syntax (JSON.parse does), only bounds what makes parsing costly. */
export function scanJson(text: string, limits: ParseLimits): FormatProblem | null {
  let depth = 0;
  let values = 0;
  let numeric = 0;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      const start = i + 1;
      let escaped = false;
      i = start;
      while (i < n) {
        const d = text.charCodeAt(i);
        if (d === BACKSLASH) {
          escaped = true;
          i += 2;
          continue;
        }
        if (d === QUOTE) break;
        i += 1;
      }
      if (i >= n) return null; // a string that does not end: JSON.parse refuses the text
      const length = i - start;
      if (length > limits.maxStringChars) return 'string_too_long';
      values += 1;
      if (length <= MAX_NUMERIC_RAW) {
        const value = decoded(text, start, i, escaped);
        if (value !== null && NUMERIC.test(value)) {
          numeric += 1;
          if (numeric > limits.maxNumericStrings) return 'numeric_strings';
        }
      }
      i += 1;
    } else {
      if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
        depth += 1;
        values += 1;
        if (depth > limits.maxDepth) return 'too_deep';
      } else if (c === CLOSE_OBJECT || c === CLOSE_ARRAY) {
        depth -= 1;
      } else if (c === COMMA) {
        values += 1;
      }
      i += 1;
    }
    if (values > limits.maxValues) return 'too_many_values';
  }
  return null;
}

/** Plain data with own properties only; the depth is already bounded by the scan. */
function toSafe(value: unknown): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item: unknown) => toSafe(item));
  if (typeof value !== 'object') return null;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !FORBIDDEN_KEYS.has(key))
      .map(([key, item]: [string, unknown]) => [key, toSafe(item)]),
  );
}

/** Parses an export. Throws FormatError, never with a part of the text. */
export function parseExport(raw: string, limits: ParseLimits): Json {
  if (raw.length > limits.maxChars) throw new FormatError('too_large');
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const first = /\S/.exec(text);
  if (first === null) throw new FormatError('not_json');
  if (first[0] !== '{' && first[0] !== '[') throw new FormatError('yaml');
  const problem = scanJson(text, limits);
  if (problem !== null) throw new FormatError(problem);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FormatError('not_json');
  }
  return toSafe(value);
}

// ---- readers: own properties only --------------------------------------------------------------------------------------------

export const isRecord = (value: Json | undefined): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isList = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);

export function field(record: JsonRecord, key: string): Json | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function str(record: JsonRecord, key: string): string | undefined {
  const value = field(record, key);
  return typeof value === 'string' ? value : undefined;
}

export function num(record: JsonRecord, key: string): number | undefined {
  const value = field(record, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function bool(record: JsonRecord, key: string): boolean | undefined {
  const value = field(record, key);
  return typeof value === 'boolean' ? value : undefined;
}

export function list(record: JsonRecord, key: string): readonly Json[] | undefined {
  const value = field(record, key);
  return isList(value) ? value : undefined;
}

export function rec(record: JsonRecord, key: string): JsonRecord | undefined {
  const value = field(record, key);
  return isRecord(value) ? value : undefined;
}

/** The records of a list (other elements dropped). */
export function records(items: readonly Json[] | undefined): JsonRecord[] {
  return (items ?? []).filter((item): item is JsonRecord => isRecord(item));
}
