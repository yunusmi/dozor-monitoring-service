// Bounded parser of the Prometheus text format 0.0.4. Every line is checked, only the wanted metrics are kept. A broken
// line makes the whole answer unusable: numbers of a half-understood page must not decide about an alert.
import { CheckFailure } from './shared/failure.ts';

export interface Sample {
  readonly labels: ReadonlyMap<string, string>;
  /** May be NaN or infinite, as sent. */
  readonly value: number;
}

export const LIMITS = {
  lines: 500_000,
  lineLength: 65_536,
  labels: 64,
  nameLength: 1024,
  /** PATH_MAX of Linux. V8 hashes texts of 16,384 characters and more by their length alone. */
  labelValue: 4096,
  samples: 50_000,
} as const;

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,9})?$/;
const SPECIAL = /^[+-]?inf(?:inity)?$/i;
const TIMESTAMP = /^-?\d{1,19}$/;
const MAX_NUMBER_LENGTH = 400;

const bad = (what: string): CheckFailure => new CheckFailure('bad_response', { what });

/** A value as Go prints and parses it; null when it is not one. */
export function parseValue(token: string): number | null {
  if (token.length === 0 || token.length > MAX_NUMBER_LENGTH) return null;
  if (/^nan$/i.test(token)) return Number.NaN;
  if (SPECIAL.test(token)) return token.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (!NUMBER.test(token)) return null;
  const value = Number(token);
  // Out of the range of a double: an error in Go as well, not an infinity.
  return Number.isFinite(value) ? value : null;
}

const isNameStart = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95;
const isNamePart = (c: number): boolean => isNameStart(c) || (c >= 48 && c <= 57);
const isBlank = (c: number): boolean => c === 32 || c === 9;

class Line {
  private readonly text: string;
  private readonly end: number;
  private at: number;

  constructor(text: string, start: number, end: number) {
    this.text = text;
    this.at = start;
    this.end = end;
  }

  private code(): number {
    return this.at < this.end ? this.text.charCodeAt(this.at) : -1;
  }

  private blanks(): void {
    while (isBlank(this.code())) this.at += 1;
  }

  private name(colons: boolean): string {
    const start = this.at;
    const first = this.code();
    if (!isNameStart(first) && !(colons && first === 58)) throw bad('name');
    this.at += 1;
    for (let c = this.code(); isNamePart(c) || (colons && c === 58); c = this.code()) this.at += 1;
    if (this.at - start > LIMITS.nameLength) throw bad('name');
    return this.text.slice(start, this.at);
  }

  private labelValue(): string {
    if (this.code() !== 34) throw bad('label');
    this.at += 1;
    let result = '';
    let from = this.at;
    for (;;) {
      const c = this.code();
      if (c === -1) throw bad('label');
      if (c === 34) break;
      if (c === 92) {
        result += this.text.slice(from, this.at);
        this.at += 1;
        const escaped = this.code();
        if (escaped === 110) result += '\n';
        else if (escaped === 34) result += '"';
        else if (escaped === 92) result += '\\';
        else throw bad('escape');
        from = this.at + 1;
      }
      this.at += 1;
    }
    result += this.text.slice(from, this.at);
    this.at += 1;
    if (result.length > LIMITS.labelValue) throw bad('label');
    return result;
  }

  private labels(): Map<string, string> {
    const labels = new Map<string, string>();
    if (this.code() !== 123) return labels;
    this.at += 1;
    for (;;) {
      this.blanks();
      if (this.code() === 125) break;
      const name = this.name(false);
      this.blanks();
      if (this.code() !== 61) throw bad('label');
      this.at += 1;
      this.blanks();
      const value = this.labelValue();
      if (labels.has(name)) throw bad('label');
      labels.set(name, value);
      if (labels.size > LIMITS.labels) throw bad('labels');
      this.blanks();
      if (this.code() === 44) this.at += 1;
      else if (this.code() !== 125) throw bad('label');
    }
    this.at += 1;
    return labels;
  }

  private token(): string {
    const start = this.at;
    while (this.at < this.end && !isBlank(this.code())) this.at += 1;
    return this.text.slice(start, this.at);
  }

  /** null: an empty line or a comment. */
  sample(): { readonly name: string; readonly sample: Sample } | null {
    this.blanks();
    if (this.code() === -1 || this.code() === 35) return null;
    const name = this.name(true);
    this.blanks();
    const labels = this.labels();
    this.blanks();
    const value = parseValue(this.token());
    if (value === null) throw bad('value');
    this.blanks();
    if (this.at < this.end) {
      if (!TIMESTAMP.test(this.token())) throw bad('timestamp');
      this.blanks();
    }
    if (this.at !== this.end) throw bad('line');
    return { name, sample: { labels, value } };
  }
}

/** The beginning of a page of node-exporter: lines that are all good, and one of the metrics of a node among them. */
export function beginsLikeScrape(start: Buffer): boolean {
  // The last line is cut, so it is not looked at.
  const end = start.lastIndexOf(0x0a);
  try {
    return parseExposition(start.subarray(0, end + 1), null).size > 0;
  } catch (error) {
    return error instanceof CheckFailure && error.code === 'too_large';
  }
}

/** Wanted metrics of a scrape (null: only the first metric of a node, whichever it is). A metric that is not there has no entry. */
export function parseExposition(body: Buffer, wanted: ReadonlySet<string> | null): ReadonlyMap<string, readonly Sample[]> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    throw bad('encoding');
  }
  // A cut answer must not be read as a shorter one ("98.7" cut to "9").
  if (!text.endsWith('\n')) throw bad('truncated');
  const found = new Map<string, Sample[]>();
  let kept = 0;
  let lines = 0;
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf('\n', start);
    lines += 1;
    // Too many good lines are a limit of the checker, a line that no exporter writes is a wrong answer.
    if (lines > LIMITS.lines) throw found.size > 0 ? new CheckFailure('too_large', { what: 'lines' }) : bad('lines');
    if (end - start > LIMITS.lineLength) throw bad('line');
    const parsed = new Line(text, start, end).sample();
    if (parsed !== null && (wanted === null ? parsed.name.startsWith('node_') && found.size === 0 : wanted.has(parsed.name))) {
      kept += 1;
      if (kept > LIMITS.samples) throw new CheckFailure('too_large', { what: 'samples' });
      const list = found.get(parsed.name);
      if (list === undefined) found.set(parsed.name, [parsed.sample]);
      else list.push(parsed.sample);
    }
    start = end + 1;
  }
  return found;
}
