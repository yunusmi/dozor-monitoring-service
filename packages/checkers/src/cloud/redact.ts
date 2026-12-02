// The response of a monitored service is customer data: it is cut to a small preview and cleaned of the check's own
// secrets (a service may echo its request headers) and of what looks like credentials or personal data.
// Order: invisible characters first (they split a secret without changing how it looks), then the secrets, then the cut.

export const REDACTED = '[redacted]';
const MIN_SECRET = 4;
const MAX_PARTS = 200;
// nodes of the search automaton; beyond it everything is hidden, so the cost has a bound
const MAX_NEEDLE_CHARS = 131_072;
// a secret may be escaped and the escape escaped again
const DECODE_ROUNDS = 3;
const MAX_VALUE = 4096;

// Authorization schemes: the word in front is public, what follows is the secret. Any other first word is part of the secret.
const SCHEMES: ReadonlySet<string> = new Set([
  'basic', 'bearer', 'token', 'digest', 'negotiate', 'ntlm', 'apikey', 'api-key', 'key', 'jwt', 'dpop', 'mac', 'hoba', 'mutual',
  'scram-sha-1', 'scram-sha-256', 'vapid', 'oauth', 'aws4-hmac-sha256', 'sharedkey', 'sso-key', 'splunk', 'gostoken',
]);

// The whole value is always a secret; behind a known scheme its rest is one too, and Basic also carries the password.
function credentials(value: string): readonly string[] {
  const whole = value.trim();
  const scheme = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s+(\S.*?)\s*$/.exec(value);
  if (scheme === null || !SCHEMES.has(scheme[1]?.toLowerCase() ?? '')) return whole === '' ? [] : [whole];
  const rest = scheme[2] ?? '';
  const list = [whole, rest];
  if (scheme[1]?.toLowerCase() === 'basic') {
    const decoded = Buffer.from(rest, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    list.push(decoded, ...(colon === -1 ? [] : [decoded.slice(colon + 1)]));
  }
  return list.filter((text) => text.length > 0);
}

// Cookies and parameters: "a=b; c=d". Short ones are flags, not secrets.
const pairValues = (value: string): readonly string[] =>
  value.split(/[;,]/).flatMap((pair) => {
    const eq = pair.indexOf('=');
    const text = eq > 0 ? pair.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1') : '';
    return text.length >= MIN_SECRET ? [text] : [];
  });

// Base64 of the secret where it starts at any byte inside a longer base64 text: only the characters that depend on the
// secret alone, so the bytes around it do not matter.
function base64Inside(bytes: Buffer): readonly string[] {
  return [0, 1, 2].flatMap((offset) => {
    const text = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const inner = text.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    return [inner, inner.replaceAll('+', '-').replaceAll('/', '_')];
  });
}

// Spellings that are not an escape of single characters (those are decoded in the text instead).
function variants(secret: string): readonly string[] {
  const utf8 = Buffer.from(secret, 'utf8');
  // a header goes over the wire as latin-1 and may come back as bytes that are not UTF-8, or as UTF-8 read as latin-1
  const latin1 = Buffer.from(secret, 'latin1');
  return [
    secret,
    secret.replaceAll(' ', '+'),
    ...[utf8, latin1].flatMap((bytes) => [...base64Inside(bytes), bytes.toString('hex')]),
    latin1.toString('utf8'),
    utf8.toString('latin1'),
  ];
}

// A secret that itself contains something that looks like an escape ("abc%41def") is echoed with other escapes around it;
// the decoded text then holds the secret decoded as well, so its decoded forms are searched too.
function decodedForms(secret: string): readonly string[] {
  const forms = [secret];
  let view: Mapped | null = identity(secret);
  for (let round = 0; round < DECODE_ROUNDS && view !== null; round += 1) {
    view = decodeRound(view);
    if (view !== null) forms.push(view.text);
  }
  return forms;
}

const foldCase = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

interface Range {
  readonly from: number;
  readonly to: number;
}

// Aho-Corasick: all secrets are searched in one pass, whatever the text and the secrets look like.
class Matcher {
  readonly #next = new Map<number, number>();
  readonly #fail: number[] = [0];
  readonly #depth: number[] = [0];
  // length of the longest secret that ends in the state
  readonly #found: number[] = [0];

  constructor(needles: readonly string[]) {
    for (const needle of needles) this.#add(needle);
    this.#link();
  }

  static #key(state: number, char: number): number {
    return state * 65_536 + char;
  }

  #add(needle: string): void {
    let state = 0;
    for (let i = 0; i < needle.length; i += 1) {
      const key = Matcher.#key(state, needle.charCodeAt(i));
      let next = this.#next.get(key);
      if (next === undefined) {
        next = this.#depth.length;
        this.#next.set(key, next);
        this.#depth.push(i + 1);
        this.#fail.push(0);
        this.#found.push(0);
      }
      state = next;
    }
    this.#found[state] = Math.max(this.#found[state] ?? 0, needle.length);
  }

  #link(): void {
    // breadth first: states were created needle by needle, so they are ordered by depth here
    const edges = [...this.#next].map(([key, to]) => ({ from: Math.floor(key / 65_536), char: key % 65_536, to }));
    edges.sort((a, b) => (this.#depth[a.to] ?? 0) - (this.#depth[b.to] ?? 0));
    for (const { from, char, to } of edges) {
      const fail = from === 0 ? 0 : this.#step(this.#fail[from] ?? 0, char);
      this.#fail[to] = fail;
      this.#found[to] = Math.max(this.#found[to] ?? 0, this.#found[fail] ?? 0);
    }
  }

  #step(from: number, char: number): number {
    for (let state = from; ; state = this.#fail[state] ?? 0) {
      const next = this.#next.get(Matcher.#key(state, char));
      if (next !== undefined) return next;
      if (state === 0) return 0;
    }
  }

  // `partialEnd`: the text was cut, so an ending that begins a secret counts as one.
  find(text: string, partialEnd: boolean): readonly Range[] {
    const ranges: Range[] = [];
    let state = 0;
    for (let i = 0; i < text.length; i += 1) {
      state = this.#step(state, text.charCodeAt(i));
      const length = this.#found[state] ?? 0;
      if (length > 0) ranges.push({ from: i + 1 - length, to: i + 1 });
    }
    const rest = this.#depth[state] ?? 0;
    if (partialEnd && rest > 0) ranges.push({ from: text.length - rest, to: text.length });
    return ranges;
  }
}

const NAMED: ReadonlyMap<string, string> = new Map(
  Object.entries({
    excl: '!', quot: '"', num: '#', dollar: '$', percnt: '%', amp: '&', apos: "'", lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',',
    period: '.', sol: '/', colon: ':', semi: ';', lt: '<', equals: '=', gt: '>', quest: '?', commat: '@', lsqb: '[', lbrack: '[', bsol: '\\',
    rsqb: ']', rbrack: ']', hat: '^', lowbar: '_', underbar: '_', grave: '`', lcub: '{', lbrace: '{', verbar: '|', vert: '|', rcub: '}', rbrace: '}',
    nbsp: ' ', tab: '\t', newline: '\n', hyphen: '-', dash: '-',
  }),
);

// One escape of any kind, or a run of percent-encoded bytes. Every alternative is bounded.
const ESCAPE =
  /\\u([0-9a-f]{4})|\\u\{0{0,8}([0-9a-f]{1,6})\}|\\x([0-9a-f]{2})|\\(["'\\/`&<>=$.:@+-])|&#0{0,8}(\d{1,7});?|&#x0{0,8}([0-9a-f]{1,6});?|&([a-z]{2,8});?|((?:%[0-9a-f]{2}){1,64})/gi;

function codePoint(text: string, radix: number): string | null {
  const value = Number.parseInt(text, radix);
  return value <= 0x10ffff ? String.fromCodePoint(value) : null;
}

function percentDecoded(run: string): string {
  return Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8');
}

function escapeValue(match: RegExpExecArray): string | null {
  const [, u4, braces, x2, simple, decimal, hex, named, percent] = match;
  if (u4 !== undefined) return String.fromCharCode(Number.parseInt(u4, 16));
  if (braces !== undefined) return codePoint(braces, 16);
  if (x2 !== undefined) return codePoint(x2, 16);
  if (simple !== undefined) return simple;
  if (decimal !== undefined) return codePoint(decimal, 10);
  if (hex !== undefined) return codePoint(hex, 16);
  if (named !== undefined) return NAMED.get(named.toLowerCase()) ?? null;
  return percent === undefined ? null : percentDecoded(percent);
}

// A text with the place in the source every character comes from.
interface Mapped {
  readonly text: string;
  // text[i] stands for source[starts[i], ends[i])
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

function decodeRound(source: Mapped): Mapped | null {
  const out: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (text: string, from: number, to: number): void => {
    for (let i = 0; i < text.length; i += 1) {
      out.push(text.charAt(i));
      starts.push(from);
      ends.push(to);
    }
  };
  let at = 0;
  let changed = false;
  const copy = (to: number): void => {
    for (; at < to; at += 1) push(source.text.charAt(at), source.starts[at] ?? 0, source.ends[at] ?? 0);
  };
  for (const match of source.text.matchAll(ESCAPE)) {
    const value = escapeValue(match);
    if (value === null) continue;
    copy(match.index);
    at = match.index + match[0].length;
    changed = true;
    // invisible characters are dropped here as well: "&#8203;" inside a secret hides nothing
    push(value.replace(INVISIBLE, ''), source.starts[match.index] ?? 0, source.ends[at - 1] ?? 0);
  }
  if (!changed) return null;
  copy(source.text.length);
  return { text: out.join(''), starts, ends };
}

function identity(text: string): Mapped {
  return {
    text,
    starts: Array.from({ length: text.length }, (_, i) => i),
    ends: Array.from({ length: text.length }, (_, i) => i + 1),
  };
}

// The same text without line breaks, also escaped ones: base64 is wrapped at 64 or 76 characters (PEM, MIME).
const LINE_BREAKS = /\r?\n|\r|\\r\\n|\\n|\\r/g;

function withoutLineBreaks(source: Mapped): Mapped | null {
  const breaks = [...source.text.matchAll(LINE_BREAKS)];
  if (breaks.length === 0) return null;
  const keep = new Array<boolean>(source.text.length).fill(true);
  for (const match of breaks) for (let i = match.index; i < match.index + match[0].length; i += 1) keep[i] = false;
  const kept = [...keep.keys()].filter((i) => keep[i] === true);
  return {
    text: kept.map((i) => source.text.charAt(i)).join(''),
    starts: kept.map((i) => source.starts[i] ?? 0),
    ends: kept.map((i) => source.ends[i] ?? 0),
  };
}

// Every pattern is linear: bounded repetition, or an unbounded one that cannot fail at the end.
const GENERIC: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]{1,40}-----[\s\S]*?(?:-----END [A-Z ]{1,40}-----|$)/g, REDACTED],
  [/\beyJ[\w-]{5,2048}\.[\w-]{5,2048}(?:\.[\w-]{0,2048})?/g, REDACTED],
  [/\b(Bearer|Basic|Token)(\s{1,4})[\w.~+/=-]{6,}/gi, `$1$2${REDACTED}`],
  [
    /((?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|session|credential)[\w-]{0,32}["']?\s{0,4}[:=]\s{0,4})(?:"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|'[^']*(?:'|$)|[^\s,;&}\]"'<]+)/gi,
    `$1${REDACTED}`,
  ],
  [/(:\/\/)[^\s/:@"']{0,256}:[^\s/@"']{1,256}@/g, `$1${REDACTED}@`],
  [/[\w.%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g, REDACTED],
];

// Characters that are not drawn: controls (except line feed, carriage return and tab), zero width, direction marks,
// fillers, line and paragraph separators, lone surrogates.
const INVISIBLE = /[^\P{Cc}\n\r\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

// The second pass removes the half of a surrogate pair the cut may have left.
export const cleanText = (text: string, maxChars: number): string =>
  text.slice(0, maxChars * 8).replace(INVISIBLE, '').slice(0, maxChars).replace(INVISIBLE, '');

const maskGeneric = (text: string): string => GENERIC.reduce((clean, [pattern, replacement]) => clean.replace(pattern, replacement), text);

export class Redactor {
  readonly #matcher: Matcher | null;
  readonly #longest: number;
  // a one-character "secret" cannot be found without destroying the text, thousands of them cannot be searched for
  readonly #hideAll: boolean;

  constructor(secrets: readonly string[]) {
    const whole = secrets.flatMap(credentials);
    const parts = [...new Set([...whole, ...secrets.flatMap(pairValues)])];
    const forms = [...new Set(parts.flatMap(decodedForms))];
    const needles = [...new Set(forms.flatMap(variants).map((text) => foldCase(text.replace(INVISIBLE, ''))))].filter((text) => text.length > 0);
    const chars = needles.reduce((sum, text) => sum + text.length, 0);
    this.#hideAll = parts.length > MAX_PARTS || chars > MAX_NEEDLE_CHARS || needles.some((text) => text.length < MIN_SECRET);
    this.#longest = needles.reduce((max, text) => Math.max(max, text.length), 0);
    this.#matcher = this.#hideAll || needles.length === 0 ? null : new Matcher(needles);
  }

  // Expects clean text.
  #withoutSecrets(text: string, complete: boolean): string {
    const matcher = this.#matcher;
    if (matcher === null) return text;
    let source = text;
    if (!complete) {
      // an escape cut in the middle would hide the beginning of a secret before it
      const tail = Math.max(0, source.length - 48);
      const escape = source.slice(tail).search(/[\\&%]/);
      if (escape !== -1) source = source.slice(0, tail + escape);
    }
    const ranges: Range[] = [];
    const search = (current: Mapped): void => {
      for (const { from, to } of matcher.find(foldCase(current.text), !complete)) {
        ranges.push({ from: current.starts[from] ?? 0, to: current.ends[to - 1] ?? source.length });
      }
    };
    let view: Mapped | null = identity(source);
    for (let round = 0; view !== null && round <= DECODE_ROUNDS; round += 1) {
      const current: Mapped = view;
      search(current);
      const unwrapped = withoutLineBreaks(current);
      if (unwrapped !== null) search(unwrapped);
      view = round < DECODE_ROUNDS ? decodeRound(current) : null;
    }
    let result = '';
    let at = 0;
    let open = -1;
    const flush = (): void => {
      if (open !== -1) result += REDACTED;
      open = -1;
    };
    for (const { from, to } of ranges.sort((a, b) => a.from - b.from || b.to - a.to)) {
      if (from >= at || open === -1) {
        flush();
        result += source.slice(at, Math.max(at, from));
        open = from;
      }
      at = Math.max(at, to);
    }
    flush();
    return result + source.slice(at);
  }

  // Own secrets and everything that looks like one: short texts such as the value a condition compares.
  value(text: string): string {
    if (this.#hideAll) return REDACTED;
    const cut = text.slice(0, MAX_VALUE + this.#longest);
    return maskGeneric(this.#withoutSecrets(cut.replace(INVISIBLE, ''), cut.length === text.length));
  }

  // `complete`: `text` is the whole body, so its end cannot be the first half of a secret.
  preview(text: string, complete: boolean, maxChars: number): string {
    if (this.#hideAll) return text === '' || maxChars === 0 ? '' : REDACTED;
    // redaction shortens the text and invisible characters take room, so more than `maxChars` is taken before the cut
    const raw = text.slice(0, (maxChars + this.#longest) * 8 + 1024);
    const clean = raw.replace(INVISIBLE, '');
    const window = clean.slice(0, (maxChars + this.#longest) * 2 + 256);
    const whole = complete && raw.length === text.length && window.length === clean.length;
    return cleanText(maskGeneric(this.#withoutSecrets(window, whole)), maxChars);
  }
}
