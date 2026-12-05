// Reading raw rows (the ops tables have no models in the API: `tenant.query` with `$n` parameters, like the incidents module).
// Malformed values never pass as valid ones: a reader throws a FoundationError (a 500), it never guesses.
import { FoundationError } from '../../app/index.ts';

export type Row = Readonly<Record<string, unknown>>;

export function str(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') throw new FoundationError(`column ${key} is not text`);
  return value;
}

export function strOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return value === null ? null : str(row, key);
}

export function date(row: Row, key: string): Date {
  const value = row[key];
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new FoundationError(`column ${key} is not a time`);
  return value;
}

export function dateOrNull(row: Row, key: string): Date | null {
  return row[key] === null ? null : date(row, key);
}

export function int(row: Row, key: string): number {
  const raw = row[key];
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new FoundationError(`column ${key} is not a number`);
  return value;
}

export function bool(row: Row, key: string): boolean {
  const value = row[key];
  if (typeof value !== 'boolean') throw new FoundationError(`column ${key} is not a flag`);
  return value;
}

/** A uuid[] column: the driver gives an array (or, for an unknown array type, its text form `{a,b}`). */
export function ids(row: Row, key: string): string[] {
  const value = row[key];
  if (Array.isArray(value) && value.every((v): v is string => typeof v === 'string')) return [...value];
  if (typeof value === 'string' && /^\{[0-9a-f,-]*\}$/i.test(value)) return value === '{}' ? [] : value.slice(1, -1).split(',');
  throw new FoundationError(`column ${key} is not a list of ids`);
}

export function object(row: Row, key: string): Readonly<Record<string, unknown>> {
  const value = row[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date) ? Object.fromEntries(Object.entries(value)) : {};
}

/**
 * `value` cut to at most `maxUnits` UTF-16 units (what the contracts count) without splitting a character: Postgres bounds text by
 * code points, so a stored text within its bound can still be longer than the contract allows, and a plain `slice` can leave half of
 * a surrogate pair, which the answer check refuses (a 500).
 */
export function fit(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const char of value) {
    if (out.length + char.length > maxUnits) break;
    out += char;
  }
  return out;
}
