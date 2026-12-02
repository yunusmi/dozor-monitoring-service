// FROZEN copy of the redaction of 55a9d33, the oracle of differential.test.ts. Test support only: never imported by product code,
// never changed. A new version may only hide more than this one.
// Database errors (Sequelize, pg) quote the data of the row: the query with its literals, the parameters, the failing row,
// the key that collided, the model instance.
import { endOfLine, endOfQuoted, endOfWord, findSeparators, findValue, type Scan } from './scan.ts';
import { REDACTED } from './secret.ts';

/** Where the trailing stack (`    at ...` lines to the very end) starts: parameters may contain line ends, a stack may not. */
function startOfStack(scan: Scan, from: number): number {
  const { text } = scan;
  let end = text.length;
  while (end > from) {
    const start = text.lastIndexOf('\n', end - 1);
    if (start < from) return end;
    scan.meter.tick(end - start);
    if (!/^\s{1,16}(?:at |\.\.\. )/.test(text.slice(start + 1, start + 40))) return end;
    end = start;
  }
  return end;
}

/** PostgreSQL logs (`parameters: $1 = 'a'`), query builders (`params: a,b`, `bindings: [...]`, `bind: [...]`). */
const PARAMETERS = /\b(?:params|parameters|bindings|bind variables|replacements)\\{0,8}["']?\s{0,4}[:=]|\bbind\\{0,8}["']?\s{0,4}[:=]\s{0,4}[[{]/i;
const FAILING_ROW = /\bfailing row contains\s{0,4}\(/i;
const KEY_DETAIL = /\bKey \([^\n]{0,200}?\)\s{0,4}=\s{0,4}\(/;
const KEY_DETAIL_END = /\) (?:already exists|is not present|is still referenced|conflicts with|is duplicated)/g;
const BAD_INPUT = /\b(?:invalid input (?:syntax|value)|value out of range|date\/time field value|duplicate entry|incorrect [a-z ]{1,40}value)/gi;
const QUERY =
  /\b(?:insert\s{1,4}into|update\s{1,4}\S{1,128}\s{1,4}set|alter\s{1,4}(?:user|role)|create\s{1,4}(?:user|role))\b|\bExecut(?:ing|ed) \(|\b(?:SELECT|DELETE)\s/i;
/** The log line of Sequelize: the bound values follow the query after a semicolon. */
const EXECUTING = /\bExecut(?:ing|ed) \([^()\n]{1,64}\):/;
/** Printed errors of Sequelize and pg: their fields carry data under ordinary names. */
const PRINTED_ERROR = /Sequelize[A-Z]|validatorKey|validatorName|\bseverity\\{0,8}["']?\s{0,4}[:=]|\bsqlState\b/;
const ERROR_FIELDS: ReadonlySet<string> = new Set([
  'sql', 'parameters', 'bind', 'detail', 'where', 'internalquery', 'fields', 'value', 'instance', 'record', 'origin_value',
]);

function literalSpans(scan: Scan, from: number): void {
  const { text } = scan;
  for (let quote = text.indexOf("'", from); quote !== -1; ) {
    const end = endOfQuoted(scan, quote, 0);
    scan.add(quote + 1, end);
    quote = text.indexOf("'", end + 1);
  }
}

export function databaseSpans(scan: Scan): void {
  const { text } = scan;
  scan.meter.tick(text.length * 8);

  for (const pattern of [PARAMETERS, FAILING_ROW]) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const start = match.index + match[0].length;
    scan.add(start, startOfStack(scan, start));
  }

  const key = KEY_DETAIL.exec(text);
  if (key !== null) {
    const start = key.index + key[0].length;
    // The last phrase, because the value may contain one.
    let end = text.length;
    for (const match of scan.match(KEY_DETAIL_END)) if (match.index >= start) end = match.index;
    scan.add(start, end);
  }

  // `invalid input syntax for type uuid: "value"`, `Duplicate entry 'value' for key`.
  let covered = 0;
  for (const match of scan.match(BAD_INPUT)) {
    if (match.index < covered) continue;
    const from = match.index + match[0].length;
    const line = text.slice(from, endOfLine(scan, from));
    covered = from + line.length;
    const first = /["']/.exec(line);
    if (first === null) continue;
    const last = line.lastIndexOf(first[0]);
    scan.add(from + first.index + 1, last > first.index ? from + last : from + line.length);
  }

  const query = QUERY.exec(text);
  if (query !== null && isQueryText(text, query.index)) literalSpans(scan, query.index);

  const executing = EXECUTING.exec(text);
  if (executing !== null) {
    const semicolon = text.indexOf(';', executing.index);
    if (semicolon !== -1) scan.add(semicolon + 1, startOfStack(scan, semicolon + 1));
  }

  if (PRINTED_ERROR.test(text)) {
    covered = 0;
    for (const separator of findSeparators(scan)) {
      if (separator.index < covered || !ERROR_FIELDS.has(separator.key.toLowerCase())) continue;
      const value = findValue(scan, separator.from, separator.colon);
      const bare = separator.colon ? endOfLine : endOfWord;
      covered = value.end ?? bare(scan, value.start);
      scan.add(value.start, covered);
    }
  }
}

/** `select` and `delete` are ordinary words: without FROM they do not start a query. */
function isQueryText(text: string, index: number): boolean {
  return !/^(?:select|delete)/i.test(text.slice(index, index + 6)) || /\bfrom\b/i.test(text.slice(index));
}

/** A query for the log: the structure and the quoted identifiers stay, literals and numbers go. */
export function redactSql(sql: string): string {
  // With comments, backslashes or dollar quotes it is not certain where a literal ends.
  if (/--|\/\*|#|\\|\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql)) return REDACTED;
  // Literals and identifiers are read in one pass: a quote of one kind inside the other does not open anything.
  // A literal without an end runs to the end of the text.
  return sql.replace(/'(?:[^']|'')*(?:'|$)|"[^"]*"|(?<![A-Za-z0-9_$.])[0-9][0-9A-Za-z.]*/g, (token) => {
    if (token.startsWith('"')) return token;
    return token.startsWith("'") ? `'${REDACTED}'` : REDACTED;
  });
}

/** Names of bound values. `params` may also be the parameters of a route: only a list of them is data of a query. */
const BOUND = new Set(['parameters', 'bind', 'binds', 'bindings', 'replacements']);
/** Own names that mark an object as an error of pg or Sequelize, also when it is a plain copy. */
const ERROR_MARKS = ['sql', 'parent', 'original', 'severity', 'constraint', 'routine', 'validatorKey', 'instance', 'reltype'] as const;
const DETAIL = new Set(['detail', 'where', 'internalQuery', 'value', 'input', 'record']);

/** What an object is for this module; `hasOwn` must not run code of the object. */
export interface DatabaseShape {
  readonly isModel: boolean;
  readonly isDatabaseError: boolean;
  readonly hasQueryText: boolean;
}

export function databaseShape(target: object, parentKey: string, isError: boolean): DatabaseShape {
  const has = (key: string): boolean => Object.hasOwn(target, key);
  return {
    isModel: has('dataValues') || has('_previousDataValues'),
    isDatabaseError: isError || parentKey === 'parent' || parentKey === 'original' || ERROR_MARKS.some(has) || (has('path') && has('value')),
    hasQueryText: has('text') || has('sql') || has('query'),
  };
}

export type FieldAction = 'keep' | 'hide' | 'sql' | 'values-only';

/** What to do with a field of an object. `isObject`, `isList`: the value is an object, an array. */
export function fieldAction(key: string, shape: DatabaseShape, value: { isObject: boolean; isList: boolean; isText: boolean }): FieldAction {
  if ((key === 'sql' || key === 'query') && value.isText) return 'sql';
  if (BOUND.has(key)) return 'hide';
  if (key === 'params' && value.isList) return 'hide';
  if (key === 'values' && value.isList && shape.hasQueryText) return 'hide';
  if (!shape.isDatabaseError) return 'keep';
  if (DETAIL.has(key)) return 'hide';
  if (key === 'instance' && value.isObject) return 'hide';
  return key === 'fields' && value.isObject && !value.isList ? 'values-only' : 'keep';
}
