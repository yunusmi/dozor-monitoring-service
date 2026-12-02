// FROZEN copy of the redaction of 55a9d33, the oracle of differential.test.ts. Test support only: never imported by product code,
// never changed. A new version may only hide more than this one.
// Values that are secret because of a name next to them: `name=value`, name/value pairs, lists, options, tables.
import { COMMAND_NAMES, isHarmlessCode, isLineKey, nameRule, pairRole, passwordOptions } from './keys.ts';
import {
  endOfLine, endOfWord, findSeparators, findValue, isBlank, isQuote, isSpace, keyBefore, sampleOf, skipSpaces, type Scan, type Separator,
  type Value,
} from './scan.ts';

/** Enough for the longest harmless code, so that a long value is never scanned again and again. */
const CODE_WINDOW = 300;
/** How far after a value the name of its pair may stand. */
const PAIR_WINDOW = 500;
const COMMAND_WINDOW = 500;

/** `service.ts:12:5` of a stack trace: a file name, not the name of a secret. */
function isSourcePosition(scan: Scan, separator: Separator): boolean {
  if (!separator.colon || !/\.[cm]?[jt]sx?$/.test(separator.key)) return false;
  return /^[0-9]{1,6}(?::[0-9]{1,6})?\)?(?:\s|$)/.test(scan.text.slice(separator.index + 1, separator.index + 21));
}

function namedValueSpans(scan: Scan, separators: readonly Separator[]): void {
  let covered = 0;
  for (const separator of separators) {
    if (separator.index < covered) continue;
    const { key, colon } = separator;
    const rule = scan.rule(key);
    if (rule === 'plain' || isSourcePosition(scan, separator)) continue;
    const value = findValue(scan, separator.from, colon);
    if (rule === 'code') {
      const code = sampleOf(scan, value, CODE_WINDOW);
      if (code === '' || isHarmlessCode(code)) continue;
    }
    const toLine = rule === 'secret' && (colon || isLineKey(key));
    // A raw header may go on after a quoted part; behind a quoted name (JSON) the closing quote is the end.
    const rawHeader = isLineKey(key) && !isQuote(scan.text.charAt(separator.index - 1));
    const bare = (): number => (toLine ? endOfLine(scan, value.start) : endOfWord(scan, value.start));
    const end = value.end === null ? bare() : rawHeader ? Math.max(value.end, bare()) : value.end;
    scan.add(value.start, end);
    covered = Math.max(covered, end);
  }
}

interface PairName {
  readonly index: number;
  readonly rule: 'secret' | 'code' | 'plain';
}

interface PairValue {
  readonly value: Value;
  readonly colon: boolean;
}

function namedPart(scan: Scan, separator: Separator): void {
  // multipart/form-data: the value is the body of the part.
  scan.meter.tick(2 * CODE_WINDOW);
  const line = /[^\r\n]*$/.exec(scan.text.slice(Math.max(0, separator.index - CODE_WINDOW), separator.index))?.[0] ?? '';
  if (!line.toLowerCase().includes('form-data')) return;
  const gap = /\r?\n\r?\n/.exec(scan.text.slice(separator.index, separator.index + CODE_WINDOW));
  if (gap === null) return;
  const start = separator.index + gap.index + gap[0].length;
  const end = scan.text.indexOf('\n--', start);
  scan.add(start, end === -1 ? scan.text.length : end);
}

/** `{"k":"X-Api-Key","v":"..."}` in any order and notation: a value is hidden when the nearest name on either side is sensitive. */
function pairSpans(scan: Scan, separators: readonly Separator[]): void {
  const names: PairName[] = [];
  const values: PairValue[] = [];
  let covered = 0;
  for (const separator of separators) {
    const role = pairRole(separator.key);
    if (role === 'none') continue;
    if (role === 'name') {
      const value = findValue(scan, separator.from, separator.colon);
      const rule = scan.rule(sampleOf(scan, value, 250).replace(/^-{1,2}/, ''));
      names.push({ index: separator.index, rule });
      if (rule === 'secret') namedPart(scan, separator);
    } else if (separator.index >= covered) {
      const value = findValue(scan, separator.from, separator.colon);
      values.push({ value, colon: separator.colon });
      covered = value.end ?? value.start;
    }
  }
  if (!names.some((name) => name.rule !== 'plain')) return;
  let next = 0;
  let hiddenTo = 0;
  for (const { value, colon } of values) {
    while (next < names.length && (names[next]?.index ?? 0) < value.start) next += 1;
    const before = names[next - 1]?.rule ?? 'plain';
    const following = names[next];
    const after = following !== undefined && following.index - (value.end ?? value.start) < PAIR_WINDOW ? following.rule : 'plain';
    const isSecret = before === 'secret' || after === 'secret';
    const isCode = (before === 'code' || after === 'code') && !isHarmlessCode(sampleOf(scan, value, CODE_WINDOW));
    if (!(isSecret || isCode) || value.start < hiddenTo) continue;
    hiddenTo = value.end ?? (colon ? endOfLine(scan, value.start) : endOfWord(scan, value.start));
    scan.add(value.start, hiddenTo);
  }
}

/** An element after a name is its value: `["Authorization","Token x"]`, `('password', 'x')`, also with escaped quotes. */
function listSpans(scan: Scan): void {
  for (const match of scan.match(/(\\{0,8}["'`])(-{0,2}[\p{L}\p{N}_.-]{1,64})\1\s{0,64},/gu)) {
    const rule = scan.rule((match[2] ?? '').replace(/^-{1,2}/, ''));
    if (rule === 'plain') continue;
    let before = match.index - 1;
    while (before >= 0 && match.index - before < 128 && isSpace(scan.text.charAt(before))) before -= 1;
    scan.meter.tick(match.index - before);
    // Behind a colon it is a value of an object, and what follows is the next key.
    if (before < 0 || !'[,('.includes(scan.text.charAt(before))) continue;
    const value = findValue(scan, match.index + match[0].length, true);
    if (rule === 'code' && isHarmlessCode(sampleOf(scan, value, CODE_WINDOW))) continue;
    scan.add(value.start, value.end ?? endOfWord(scan, value.start));
  }
}

/** `password 'value'`: a quoted string right after a name, without a separator (SQL, messages). */
function adjacentQuoteSpans(scan: Scan): void {
  const { text } = scan;
  let covered = 0;
  for (const match of scan.match(/[\p{L}\p{N}_-] {1,4}(\\{0,4})["'`]/gu)) {
    if (match.index < covered) continue;
    const quote = match.index + match[0].length - 1;
    if (scan.rule(keyBefore(scan, match.index + 1)) !== 'secret') continue;
    const value = findValue(scan, quote - (match[1] ?? '').length, false);
    const end = value.end ?? text.length;
    scan.add(value.start, end);
    covered = end;
  }
}

/** `-p value`, `-pvalue`, `--user=value`, `"-p", "value"` in a part of a command line. */
function commandOption(scan: Scan, start: number, line: string, name: string): void {
  scan.meter.tick(line.length);
  let hiddenTo = 0;
  for (let at = line.indexOf(name); at !== -1; at = line.indexOf(name, at + name.length)) {
    const after = start + at + name.length;
    if (after < hiddenTo || !(isSpace(line.charAt(at - 1)) || isQuote(line.charAt(at - 1)))) continue;
    const glue = /^(?:=|["'],?)?/.exec(scan.text.slice(after, after + 2))?.[0].length ?? 0;
    const value = findValue(scan, after + glue, false);
    hiddenTo = value.end ?? endOfWord(scan, value.start);
    scan.add(value.start, hiddenTo);
  }
}

/** `--password value` and the password options of known commands: `curl -u name:value`, `mysql -pvalue`. */
function optionSpans(scan: Scan): void {
  for (const match of scan.match(/(?<!-)--([A-Za-z][A-Za-z0-9_-]{0,63})[ \t]{1,8}/g)) {
    if (nameRule(match[1] ?? '') !== 'secret') continue;
    const value = findValue(scan, match.index + match[0].length, false);
    scan.add(value.start, value.end ?? endOfWord(scan, value.start));
  }
  const commands = new RegExp(`(?<![A-Za-z0-9_-])(${COMMAND_NAMES.join('|')})(?:\\.exe)?(?=[\\s"'])`, 'g');
  const found = [...scan.match(commands)];
  /** Password options in force and the position up to which they are: commands may be nested (`docker exec db mysql -p...`). */
  const inForce = new Map<string, number>();
  for (const [index, command] of found.entries()) {
    const start = command.index + command[0].length;
    for (const name of passwordOptions(command[1] ?? '')) inForce.set(name, start + COMMAND_WINDOW);
    const limit = Math.min(start + COMMAND_WINDOW, found[index + 1]?.index ?? scan.text.length);
    const line = /^[^\r\n]*/.exec(scan.text.slice(start, limit))?.[0] ?? '';
    for (const [name, until] of inForce) if (until > start) commandOption(scan, start, line, name);
    if (start + line.length < limit) inForce.clear();
  }
  // `-u name:value` of any command.
  for (const match of scan.match(/(?<=[\s"'`,[])(?:-u|-U|--user|--proxy-user)(?:=|["'`]?,?[ \t]{0,8})["'`]?([^\s:"'`]{0,128}:)/g)) {
    const start = match.index + match[0].length - (match[1] ?? '').length;
    const quote = scan.text.charAt(start - 1);
    scan.add(start, isQuote(quote) ? findValue(scan, start - 1, false).end ?? scan.text.length : endOfWord(scan, start));
  }
}

/** `<password>value</password>`. */
function elementSpans(scan: Scan): void {
  for (const match of scan.match(/<([A-Za-z][A-Za-z0-9_.:-]{0,63})[^<>]{0,200}>/g)) {
    if (scan.rule(match[1] ?? '') !== 'secret') continue;
    const start = match.index + match[0].length;
    const end = scan.text.indexOf('<', start);
    scan.add(start, end === -1 ? scan.text.length : end);
  }
}

const MAX_TABLE_HEADER = 1000;

/** The header of a table with a sensitive column: every cell is a plain name. */
function isSensitiveHeader(scan: Scan, line: string): boolean {
  if (line.length > MAX_TABLE_HEADER) return false;
  return ['|', '\t', ',', ';', '  '].some((delimiter) => {
    if (!line.includes(delimiter)) return false;
    scan.meter.tick(line.length);
    const cells = line.split(delimiter).map((cell) => cell.trim().replace(/^["']|["']$/g, '')).filter((cell) => cell !== '');
    const name = delimiter === '|' ? /^[\p{L}_][\p{L}\p{N}_ .-]{0,63}$/u : /^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u;
    return cells.length > 1 && cells.every((cell) => name.test(cell)) && cells.some((cell) => scan.rule(cell) === 'secret');
  });
}

/** Aligned output: `Password    value`, `password | value`, `password ... value`, and tables with a sensitive column. */
function lineSpans(scan: Scan): void {
  const { text } = scan;
  let inTable = false;
  for (let start = 0; start < text.length; ) {
    const end = endOfLine(scan, start);
    const line = text.slice(start, end);
    if (line.trim() === '') {
      // CRLF produces an empty line of its own: only a real blank line ends the table.
      if (!(text.charAt(start - 1) === '\r' && text.charAt(start) === '\n')) inTable = false;
    } else if (inTable) {
      scan.add(start, end);
    } else {
      inTable = isSensitiveHeader(scan, line);
      const aligned = /^\s{0,64}([\p{L}\p{N}_.-]{1,64})(?:\t| {2,}|[ \t]{0,64}(?:\||->|→|\.{2,}))[ \t]{0,64}(?=\S)/u.exec(line);
      if (aligned !== null && scan.rule(aligned[1] ?? '') === 'secret') scan.add(start + aligned[0].length, end);
    }
    start = end + 1;
  }
}

/** `password -> value` and `password => value` inside a line. */
function arrowSpans(scan: Scan): void {
  for (const match of scan.match(/(?:->|→)/g)) {
    if (scan.rule(keyBefore(scan, match.index)) !== 'secret') continue;
    const from = skipSpaces(scan, match.index + match[0].length, false);
    if (from >= scan.text.length || isBlank(scan.text.charAt(from))) continue;
    const value = findValue(scan, from, false);
    scan.add(value.start, value.end ?? endOfWord(scan, value.start));
  }
}

export function namedSpans(scan: Scan): void {
  const separators = findSeparators(scan);
  namedValueSpans(scan, separators);
  pairSpans(scan, separators);
  listSpans(scan);
  adjacentQuoteSpans(scan);
  optionSpans(scan);
  elementSpans(scan);
  lineSpans(scan);
  arrowSpans(scan);
}
