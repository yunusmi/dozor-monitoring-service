import type { HttpExpect } from './http.ts';

const missing = 'поле JSON отсутствует';
const invalid = 'значение JSON не является числом';
const hidden = 'значение JSON вне допустимых границ';
const number = String.raw`-?\d+(?:\.\d+)?(?:e[+-]?\d+)?`;
const pattern = new RegExp(`^значение (${number}), ожидалось (не меньше|не больше) (${number})$`);

// Only canonical finite numbers can leave a redacted assertion for an incident title.
export function comparisonText(key: string, actual: string | null, expect: HttpExpect): string | null {
  if (key === 'checks.http.json_path_missing') return missing;
  if (key === 'checks.http.json_path_not_number') return invalid;
  if (key !== 'checks.http.json_path_out_of_range') return null;
  const n = Number(actual?.replace(/^"|"$/g, ''));
  if (!Number.isFinite(n)) return hidden;
  if (expect.gte !== undefined && n < expect.gte) return `значение ${n}, ожидалось не меньше ${expect.gte}`;
  if (expect.lte !== undefined && n > expect.lte) return `значение ${n}, ожидалось не больше ${expect.lte}`;
  return hidden;
}

export function isComparison(value: string): boolean {
  return value === missing || value === invalid || value === hidden || (value.length < 120 && pattern.test(value));
}

export function localizedComparison(text: string, locale: string | null | undefined): string {
  if (locale !== 'en') return text;
  const start = text.lastIndexOf(': ') + 2;
  const prefix = start === 1 ? '' : text.slice(0, start);
  const detail = text.slice(prefix.length);
  if (detail === missing) return prefix + 'JSON field is missing';
  if (detail === invalid) return prefix + 'JSON value is not a number';
  if (detail === hidden) return prefix + 'JSON value is outside the allowed range';
  const match = pattern.exec(detail);
  return match === null ? text : `${prefix}value ${match[1]}, expected ${match[2] === 'не меньше' ? 'at least' : 'at most'} ${match[3]}`;
}
