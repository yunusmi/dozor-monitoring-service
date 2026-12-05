// JSON values and canonical serialisation: the document is plain data, so the same input gives the same bytes.
import { createHash } from 'node:crypto';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isList(v: Json | undefined): v is readonly Json[] {
  return Array.isArray(v);
}

/** The string a value is; anything else is a bug of the caller. */
export function text(v: Json | undefined, what: string): string {
  if (typeof v !== 'string') throw new Error(`${what} is not a string`);
  return v;
}

export function isObject(v: Json | undefined): v is { readonly [key: string]: Json } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Checks that a value is JSON (no undefined values in arrays, no NaN/Infinity, no functions) and drops undefined object members. */
export function toJson(value: unknown, path = '$'): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path}: a non-finite number cannot be written as JSON`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item: unknown, i) => toJson(item, `${path}[${String(i)}]`));
  if (typeof value === 'object') {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJson(v, `${path}.${k}`);
    }
    return out;
  }
  throw new Error(`${path}: ${typeof value} is not JSON`);
}

/** The same value with object keys sorted at every depth (array order is kept: it is meaningful). */
export function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k] ?? null);
    return out;
  }
  return value;
}

/** Canonical text: sorted keys, two-space indent, one trailing newline. */
export function canonicalJson(value: Json): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

/** First 8 hex digits of the sha256 of the canonical, compact JSON of a value. */
export function shortHash(value: Json): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(value))).digest('hex').slice(0, 8);
}

/** First 12 hex digits: a name that is a content hash (shared schemas). */
export function shortHashLong(value: Json): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(value))).digest('hex').slice(0, 12);
}
