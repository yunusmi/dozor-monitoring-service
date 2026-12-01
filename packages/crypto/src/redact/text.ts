// Redaction of free text (error messages, stacks, command output).
// Every detector marks ranges of the ORIGINAL text and the union is cut out once: detectors cannot hide secrets from each other.
// Borders are chosen towards hiding too much. All patterns are bounded or linear.
import { isHarmlessCode, isLineKey, keyRule } from './keys.ts';
import { REDACTED } from './secret.ts';

/** Longer text is cut before the scan. */
export const MAX_TEXT_LENGTH = 65_536;
export const TRUNCATED = '[truncated]';

type Span = readonly [start: number, end: number];

/** Values that are recognisable without a name. */
const VALUE_PATTERNS: readonly RegExp[] = [
  // Tokens of this service.
  /dz_[a-z]{2,10}_[A-Za-z0-9]{6,}/g,
  // Entries of ENCRYPTION_KEY.
  /:(?:active|decrypt):[A-Za-z0-9+/_-]{16,}={0,2}/g,
  // HTTP credentials.
  /\b(?:bearer|basic|negotiate|digest)[ \t]{1,8}[A-Za-z0-9._~+/=-]{6,}/gi,
  // JWT, also cut after the first part.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,4}/g,
  // Telegram bot tokens (also inside /bot<token>/method).
  /[0-9]{6,12}:[A-Za-z0-9_-]{30,}/g,
  // GitHub, GitLab, Slack.
  /(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-)[A-Za-z0-9_-]{10,}/g,
];

/** Enough for the longest harmless code, so that a long value is never scanned again and again. */
const CODE_WINDOW = 300;

function isSpace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function endOfLine(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '\n' || text[i] === '\r') return i;
  }
  return text.length;
}

function endOfWord(text: string, from: number): number {
  let i = from;
  while (i < text.length && !isSpace(text[i])) i += 1;
  return i;
}

const EMAIL_CHAR = /[^\s"'`<>()[\],;:=@/\\]/;

/** Email addresses: a domain with a dot and a letter after it, so that `package@1.2.3` and `root@host` stay. */
function emailSpans(text: string, spans: Span[]): void {
  const userInfoEnds = new Set(spans.map((span) => span[1]));
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    // The user info of a URL is hidden already, its host stays readable.
    if (userInfoEnds.has(at)) continue;
    let start = at;
    while (start > 0 && at - start < 128 && EMAIL_CHAR.test(text.charAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end < text.length && end - at < 254 && EMAIL_CHAR.test(text.charAt(end))) end += 1;
    if (start < at && /\.\p{L}/u.test(text.slice(at, end))) spans.push([start, end]);
  }
}

/** User info of a URL: from `://` to the last `@` before white space, because passwords contain `/`, `@`, `#` and quotes. */
function urlSpans(text: string, spans: Span[]): void {
  let from = text.indexOf('://');
  while (from !== -1) {
    const start = from + 3;
    const end = endOfWord(text, start);
    const at = start + text.slice(start, end).lastIndexOf('@');
    // A file URL has no user info, and paths of packages contain `@`.
    const isFile = text.slice(Math.max(0, start - 7), start).toLowerCase() === 'file://';
    if (at > start && !isFile) spans.push([start, at]);
    from = text.indexOf('://', end);
  }
}

function privateKeySpans(text: string, spans: Span[]): void {
  let open: number | null = null;
  for (const match of text.matchAll(/-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g)) {
    if (match[1] === 'BEGIN') {
      open ??= match.index;
    } else {
      // An END without a BEGIN: the text starts in the middle of a key.
      spans.push([open ?? 0, match.index + match[0].length]);
      open = null;
    }
  }
  // Cut off in the middle: the rest is key material.
  if (open !== null) spans.push([open, text.length]);
}

/** The name before a separator: `password`, `"password"`, `\"password\"`, `user[password]`. */
function keyBefore(text: string, separator: number): string {
  let end = separator;
  for (let i = 0; i < 8 && /["'`\\\]\s]/.test(text.charAt(end - 1)); i += 1) end -= 1;
  let start = end;
  while (start > 0 && end - start < 64 && /[\p{L}\p{N}_.-]/u.test(text.charAt(start - 1))) start -= 1;
  return text.slice(start, end);
}

/** The end of a quoted string opened at `quote`; `escapes` is the number of backslashes before the opening quote. */
function endOfQuoted(text: string, quote: number, escapes: number): number {
  const char = text[quote];
  let backslashes = 0;
  for (let i = quote + 1; i < text.length; i += 1) {
    if (text[i] === '\\') {
      backslashes += 1;
      continue;
    }
    if (text[i] === char && backslashes === escapes) {
      // A doubled quote is an escaped quote (SQL, libpq).
      if (text[i + 1] !== char) return i - escapes;
      i += 1;
    }
    backslashes = 0;
  }
  return text.length;
}

interface Value {
  readonly start: number;
  /** Set for a quoted string, a nested structure or a YAML block; otherwise the value is a bare word or line. */
  readonly end: number | null;
}

/** Where the value after a separator starts and, if it has a border of its own, ends. */
function findValue(text: string, from: number, acrossLines: boolean): Value {
  let start = from;
  while (start < text.length && (acrossLines ? isSpace(text[start]) : text[start] === ' ' || text[start] === '\t')) start += 1;
  let quote = start;
  while (text[quote] === '\\') quote += 1;
  const char = text[quote];
  if (char === '"' || char === "'" || char === '`') return { start: quote + 1, end: endOfQuoted(text, quote, quote - start) };
  // The end of a nested structure or a YAML block is not known, everything after it goes.
  const opensStructure = quote === start && char !== undefined && '{[|>'.includes(char);
  if (opensStructure && !text.startsWith(REDACTED, start)) return { start, end: text.length };
  return { start, end: null };
}

/** `service.ts:12:5` of a stack trace: a file name, not the name of a secret. */
function isSourcePosition(key: string, text: string, from: number): boolean {
  return /\.[cm]?[jt]sx?$/.test(key) && /^[0-9]{1,6}(?::[0-9]{1,6})?\)?(?:\s|$)/.test(text.slice(from, from + 20));
}

function namedValueSpans(text: string, spans: Span[]): void {
  let i = 0;
  while (i < text.length) {
    const separator = text[i];
    if (separator === '=' || separator === ':') {
      const colon = separator === ':';
      const key = keyBefore(text, i);
      const rule = keyRule(key);
      if (rule !== 'plain' && !(colon && isSourcePosition(key, text, i + 1))) {
        const from = text[i + 1] === '>' || text[i + 1] === '=' ? i + 2 : i + 1;
        const value = findValue(text, from, colon);
        const sample = text.slice(value.start, Math.min(value.start + CODE_WINDOW, value.end ?? text.length));
        const code = value.end === null ? (sample.split(/[\s&,;)}\]]/, 1)[0] ?? '') : sample;
        if (rule === 'secret' || !(code === '' || isHarmlessCode(code))) {
          const toLine = rule === 'secret' && (colon || isLineKey(key));
          // A raw header may go on after a quoted part; behind a quoted name (JSON) the closing quote is the end.
          const rawHeader = isLineKey(key) && !/["'`]/.test(text.charAt(i - 1));
          const bare = (): number => (toLine ? endOfLine(text, value.start) : endOfWord(text, value.start));
          const end = value.end === null ? bare() : rawHeader ? Math.max(value.end, bare()) : value.end;
          if (end > value.start) {
            spans.push([value.start, end]);
            i = end;
            continue;
          }
        }
      }
    }
    i += 1;
  }
}

/** `--password value` of a command line. */
function optionSpans(text: string, spans: Span[]): void {
  for (const match of text.matchAll(/(?<!-)--([A-Za-z][A-Za-z0-9_-]{0,63})[ \t]{1,8}/g)) {
    if (keyRule(match[1] ?? '') !== 'secret') continue;
    const value = findValue(text, match.index + match[0].length, false);
    spans.push([value.start, value.end ?? endOfWord(text, value.start)]);
  }
}

/** `<password>value</password>`. */
function elementSpans(text: string, spans: Span[]): void {
  for (const match of text.matchAll(/<([A-Za-z][A-Za-z0-9_.:-]{0,63})[^<>]{0,200}>/g)) {
    if (keyRule(match[1] ?? '') !== 'secret') continue;
    const start = match.index + match[0].length;
    const end = text.indexOf('<', start);
    spans.push([start, end === -1 ? text.length : end]);
  }
}

function replaceSpans(text: string, spans: Span[]): string {
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let position = 0;
  for (const [start, end] of spans) {
    if (end <= position || end <= start) continue;
    if (start >= position) out += text.slice(position, start) + REDACTED;
    position = end;
  }
  return out + text.slice(position);
}

/** Never throws. The result has the secrets replaced with `[redacted]`. */
export function redactText(text: string): string {
  if (typeof text !== 'string') return REDACTED;
  let input = text;
  let suffix = '';
  if (text.length > MAX_TEXT_LENGTH) {
    // A word cut in the middle is not recognisable any more (a connection string before its `@`), so it is dropped.
    let end = MAX_TEXT_LENGTH;
    while (end > 0 && !isSpace(text[end - 1])) end -= 1;
    input = text.slice(0, end);
    suffix = TRUNCATED;
  }
  const spans: Span[] = [];
  urlSpans(input, spans);
  emailSpans(input, spans);
  for (const pattern of VALUE_PATTERNS) {
    for (const match of input.matchAll(pattern)) spans.push([match.index, match.index + match[0].length]);
  }
  privateKeySpans(input, spans);
  namedValueSpans(input, spans);
  optionSpans(input, spans);
  elementSpans(input, spans);
  return replaceSpans(input, spans) + suffix;
}
