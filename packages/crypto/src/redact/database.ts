// Database errors (Sequelize, pg) quote the data of the row: the query with its literals, the parameters, the failing row,
// the key that collided, the model instance.
import { endOfLine, endOfWord, findSeparators, findValue, type Scan } from './scan.ts';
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
const PARAMETERS = /\b(params|parameters|bindings|bind variables|bind|replacements)\\{0,8}["']?\s{0,4}[:=]/gi;
/** `invalid parameters: name is required`: an explanation, not a list of values. */
const EXPLAINED = /\b(?:invalid|missing|unknown|bad|wrong|illegal|required|unexpected|unsupported|too many|too few|of the|the)\s{1,4}$/i;
// English and Russian (lc_messages = ru) texts of the server.
const FAILING_ROW = /(?:\bfailing row contains|ошибочная строка содержит)\s{0,4}\(/i;
const KEY_DETAIL = /(?:\bKey|Ключ) \\{0,4}"?\([^\n]{0,200}?\)\s{0,4}=\s{0,4}\(/;
const KEY_DETAIL_END = /\)\\{0,4}"? (?:already exists|is not present|is still referenced|conflicts with|is duplicated|уже существует|отсутствует в таблице|всё ещё есть ссылки|все еще есть ссылки|конфликтует)/g;
const BAD_INPUT =
  /(?:\binvalid input (?:syntax|value)|\bvalue out of range|\bdate\/time field value|\bduplicate entry|\bincorrect [a-z ]{1,40}value|неверн[а-я]{1,4} (?:синтаксис|значение)|значение вне диапазона|значение поля типа дата\/время)/gi;
/** A numbered placeholder: whatever stands next to it under `params` is a bound value. */
const PLACEHOLDER = /\$[1-9][0-9]{0,2}\b/;
const QUERY =
  /\b(?:insert\s{1,4}into|update\s{1,4}\S{1,128}\s{1,4}set|alter\s{1,4}(?:user|role)|create\s{1,4}(?:user|role))\b|\bExecut(?:ing|ed) \(|\b(?:SELECT|DELETE)\s/i;
/** The log line of Sequelize: the bound values follow the query after a semicolon. */
const EXECUTING = /\bExecut(?:ing|ed) \([^()\n]{1,64}\):/;
/** Printed errors of Sequelize and pg: their fields carry data under ordinary names. Two different marks make an error. */
const PRINTED_MARKS: readonly RegExp[] = [
  /\bSequelize[A-Z][A-Za-z]{0,64}Error\b/,
  /\bSequelize[A-Z]/,
  /\bvalidatorKey\b/,
  /\bvalidatorName\b/,
  /\bseverity\\{0,8}["']?\s{0,4}[:=]\s{0,4}\\{0,8}["']?(?:ERROR|FATAL|PANIC|WARNING|NOTICE)\b/,
  /\bcode\\{0,8}["']?\s{0,4}[:=]\s{0,4}\\{0,8}["']?[0-9A-Z]{5}\b/,
  /\b(?:sqlState|internalQuery|internalPosition)\b/,
  /\broutine\\{0,8}["']?\s{0,4}[:=]/,
];
const ERROR_FIELDS: ReadonlySet<string> = new Set([
  'sql', 'parameters', 'bind', 'detail', 'where', 'internalquery', 'fields', 'value', 'instance', 'record', 'origin_value',
]);

/** Words after which a quote opens a literal although there is no space: `LIKE'x'`. */
const BEFORE_LITERAL = /(?:^|[^A-Za-z0-9_])(?:values|in|i?like|and|or|not|select|then|else|when|as|from|by|set|password|escape|is|e|n|b|x)$/i;

/** `don't`, `it's`, `users' rights`: an apostrophe of a sentence does not open a literal. */
function isApostrophe(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 12), index);
  if (!/\p{L}$/u.test(before) || BEFORE_LITERAL.test(before)) return false;
  const after = text.slice(index + 1, index + 4);
  return /^(?:t|s|re|ve|ll|d|m)(?![\p{L}\p{N}_'])/iu.test(after) || (/s$/i.test(before) && /^[\s.,;:!?)]/.test(after));
}

/** The closing quote of a literal, -1 without one. A backslash before a quote stops the search there. */
function literalEnd(text: string, quote: number): number {
  let end = text.indexOf("'", quote + 1);
  while (end !== -1 && text.charAt(end - 1) !== '\\' && text.charAt(end + 1) === "'") end = text.indexOf("'", end + 2);
  return end;
}

function literalSpans(scan: Scan, from: number): void {
  const { text } = scan;
  for (let quote = text.indexOf("'", from); quote !== -1; ) {
    scan.meter.tick(16);
    if (isApostrophe(text, quote)) {
      quote = text.indexOf("'", quote + 1);
      continue;
    }
    const end = literalEnd(text, quote);
    scan.meter.tick((end === -1 ? text.length : end) - quote);
    // Without an end, or with a backslash before the end (an escaped quote in one dialect, the last character in another), it is
    // not known where the literal ends.
    if (end === -1 || text.charAt(end - 1) === '\\') {
      scan.add(quote + 1, startOfStack(scan, quote + 1));
      return;
    }
    scan.add(quote + 1, end);
    quote = text.indexOf("'", end + 1);
  }
}

function parameterSpans(scan: Scan, hasQuery: boolean): void {
  const { text } = scan;
  for (const match of scan.match(PARAMETERS)) {
    const start = match.index + match[0].length;
    const next = text.slice(start, start + 16).trimStart();
    const isNumbered = /^\\{0,4}["']?\$[0-9]/.test(next);
    // An object under `params` may be the parameters of a route.
    const opening = (match[1] ?? '').toLowerCase() === 'params' ? /^\\{0,4}[["']/ : /^\\{0,4}[[{"']/;
    const isData = opening.test(next) && !EXPLAINED.test(text.slice(Math.max(0, match.index - 24), match.index));
    const isList = (match[1] ?? '').toLowerCase() !== 'bind' || /^[[{]/.test(next);
    if (!isNumbered && !(isList && (hasQuery || isData))) continue;
    // Up to the end of the line, so that a value cannot hide the lines after it; a line that ends with a comma goes on in the next
    // one, and a list that is cut by a line end goes on to the next closing bracket.
    let lineEnd = endOfLine(scan, start);
    while (lineEnd < text.length && text.slice(start, lineEnd).trimEnd().endsWith(',')) lineEnd = endOfLine(scan, lineEnd + 1);
    // The end of a bracketed list from the brackets of the text: a bracket inside a string of the list does not end it. Without
    // its closing bracket the list runs to the end of the text.
    const bracket = /^\\{0,4}[[{]/.test(next) ? start + text.slice(start, start + 16).search(/[[{]/) : -1;
    const opened = bracket === -1 ? -1 : (scan.structure().end(bracket) ?? text.length);
    scan.add(start, Math.max(lineEnd, opened));
    return;
  }
}

export function databaseSpans(scan: Scan): void {
  const { text } = scan;
  scan.meter.tick(text.length * 8);

  const query = QUERY.exec(text);
  const isQuery = query !== null && isQueryText(text, query.index);
  parameterSpans(scan, isQuery || PLACEHOLDER.test(text));

  const row = FAILING_ROW.exec(text);
  if (row !== null) {
    const start = row.index + row[0].length;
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

  if (isQuery) literalSpans(scan, query.index);

  const executing = EXECUTING.exec(text);
  if (executing !== null) {
    const semicolon = text.indexOf(';', executing.index);
    if (semicolon !== -1) scan.add(semicolon + 1, startOfStack(scan, semicolon + 1));
  }

  if (PRINTED_MARKS.filter((mark) => mark.test(text)).length >= 2) {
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
const DETAIL = new Set(['detail', 'where', 'internalQuery', 'value', 'input', 'record']);
/** Own names that only errors of pg and Sequelize have. */
const MARK_NAMES = [
  'sql', 'routine', 'constraint', 'schema', 'internalQuery', 'internalPosition', 'reltype', 'validatorKey', 'validatorName', 'validatorArgs', 'parameters',
] as const;
const SEVERITIES = new Set(['ERROR', 'FATAL', 'PANIC', 'WARNING', 'NOTICE', 'DEBUG', 'INFO', 'LOG']);
/** SQLSTATE: five characters with a digit (`23505`, `42P01`); `EPIPE` or `EPERM` of the system are not. */
const SQLSTATE = /^(?=[A-Z]{0,4}[0-9])[0-9A-Z]{5}$/;
/** ValidationErrorItem of Sequelize. */
const ITEM_ORIGINS = new Set(['CORE', 'DB', 'FUNCTION']);
const ITEM_TYPES = new Set(['notnull violation', 'string violation', 'unique violation', 'validation error']);

/** What an object is for this module. */
export interface DatabaseShape {
  readonly isModel: boolean;
  readonly isDatabaseError: boolean;
  readonly hasQueryText: boolean;
}

export function isSqlText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  // Comments in front of the statement (`/* c */ insert ...`, `-- c\n select ...`).
  const statement = value.slice(0, 4096).replace(/^(?:\s|\/\*[^]*?\*\/|--[^\n]*(?:\n|$))*/, '');
  return PLACEHOLDER.test(value) || /^(?:select|insert|update|delete|with|merge|alter|create|drop|call|copy|begin|explain)\s/i.test(statement);
}

/** `read` gives own data properties and must not run code of the object. */
export function databaseShape(target: object, parentKey: string, isError: boolean, read: (target: object, key: string) => unknown): DatabaseShape {
  const has = (key: string): boolean => Object.hasOwn(target, key);
  const text = (key: string): string => {
    const value = read(target, key);
    return typeof value === 'string' ? value : '';
  };
  const isObject = (key: string): boolean => {
    const value = read(target, key);
    return typeof value === 'object' && value !== null;
  };
  const isNested = parentKey === 'parent' || parentKey === 'original';
  // One mark is not enough: checks and incidents have a severity, a constraint, a parent, a path and a value, too.
  const marks = [
    ...MARK_NAMES.map(has),
    isError,
    isNested,
    isNested && has('detail') && has('where'),
    has('table') && has('index'),
    SEVERITIES.has(text('severity')),
    SQLSTATE.test(text('code')),
    // A SQLSTATE together with the texts of the server: a stripped copy of a pg error.
    SQLSTATE.test(text('code')) && (text('detail') !== '' || text('where') !== ''),
    ITEM_ORIGINS.has(text('origin')),
    ITEM_TYPES.has(text('type').toLowerCase()),
    // `original` is a name of Sequelize: its text of the server is enough.
    parentKey === 'original' && (has('detail') || has('where')),
    isError && text('name').startsWith('Sequelize'),
    // A copy of a Sequelize error keeps its name: that alone is enough.
    /^Sequelize[A-Z][A-Za-z]{0,64}Error$/.test(text('name')),
    /^Sequelize[A-Z][A-Za-z]{0,64}Error$/.test(text('name')),
    isObject('parent') && isObject('original'),
    has('instance') && has('path') && has('value'),
    isObject('record') && has('errors'),
    isObject('record') && has('errors'),
    isError && isObject('record'),
  ].filter(Boolean).length;
  return {
    isModel: has('dataValues') || has('_previousDataValues'),
    isDatabaseError: marks >= 2,
    hasQueryText: has('sql') || isSqlText(read(target, 'text')) || isSqlText(read(target, 'query')),
  };
}

export type FieldAction = 'keep' | 'hide' | 'sql' | 'values-only';

/** What to do with a field of an object. `isObject`, `isList`: the value is an object, an array; `text`: the value itself. */
export function fieldAction(key: string, shape: DatabaseShape, value: { isObject: boolean; isList: boolean; text: unknown }): FieldAction {
  if (key === 'sql' ? typeof value.text === 'string' : key === 'query' && isSqlText(value.text)) return 'sql';
  if (BOUND.has(key)) return 'hide';
  if (key === 'params' && value.isList) return 'hide';
  if (key === 'values' && value.isList && shape.hasQueryText) return 'hide';
  if (!shape.isDatabaseError) return 'keep';
  if (DETAIL.has(key)) return 'hide';
  if (key === 'instance' && value.isObject) return 'hide';
  // OptimisticLockError: the values of the row.
  if (key === 'values' && value.isObject) return value.isList ? 'hide' : 'values-only';
  return key === 'fields' && value.isObject && !value.isList ? 'values-only' : 'keep';
}
