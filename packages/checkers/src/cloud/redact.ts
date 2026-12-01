// The response of a monitored service is customer data: it is cut to a small preview and cleaned of the check's own
// secrets (a service may echo its request headers) and of what looks like credentials or personal data.

export const REDACTED = '[redacted]';
const MIN_SECRET = 4;
const MAX_PARTS = 200;

const htmlEscape = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

// The spellings a service may echo a value in.
function variants(secret: string): readonly string[] {
  const base64 = Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, '');
  const json = JSON.stringify(secret).slice(1, -1);
  const percent = encodeURIComponent(secret);
  return [
    secret,
    json,
    json.replaceAll('/', '\\/'),
    percent,
    percent.replaceAll('%20', '+'),
    htmlEscape(secret),
    base64,
    base64.replaceAll('+', '-').replaceAll('/', '_'),
  ];
}

// "Bearer abc" is a secret as a whole and in parts; Basic also carries the login and the password.
function credentials(value: string): readonly string[] {
  const list = [value.trim()];
  const scheme = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s+(\S.*?)\s*$/.exec(value);
  if (scheme !== null) {
    const rest = scheme[2] ?? '';
    list.push(rest);
    if (scheme[1]?.toLowerCase() === 'basic') {
      const decoded = Buffer.from(rest, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      list.push(decoded, ...(colon === -1 ? [] : [decoded.slice(colon + 1)]));
    }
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

// Control and bidirectional formatting characters and lone surrogates, except line feed, carriage return and tab.
const INVISIBLE = /[^\P{Cc}\n\r\t]|[\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;

// The second pass removes the half of a surrogate pair the cut may have left.
export const cleanText = (text: string, maxChars: number): string =>
  text.replace(INVISIBLE, '').slice(0, maxChars).replace(INVISIBLE, '');

export class Redactor {
  readonly #pattern: RegExp | null;
  readonly #needles: readonly string[];
  // a one-character "secret" cannot be found without destroying the text, thousands of them cannot be searched for
  readonly #hideAll: boolean;

  constructor(secrets: readonly string[]) {
    const whole = secrets.flatMap(credentials);
    const parts = [...new Set([...whole, ...secrets.flatMap(pairValues)])];
    this.#hideAll = parts.length > MAX_PARTS || whole.some((text) => text.length < MIN_SECRET);
    this.#needles = this.#hideAll ? [] : [...new Set(parts.flatMap(variants))].sort((a, b) => b.length - a.length);
    const escaped = this.#needles.map((text) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
    this.#pattern = escaped.length === 0 ? null : new RegExp(escaped.join('|'), 'gi');
  }

  // Own secrets only: short texts such as the value a condition compares.
  secrets(text: string): string {
    if (this.#hideAll) return REDACTED;
    return this.#pattern === null ? text : text.replace(this.#pattern, REDACTED);
  }

  // `complete`: `text` is the whole body, so its end cannot be the first half of a secret.
  preview(text: string, complete: boolean, maxChars: number): string {
    if (this.#hideAll) return text === '' ? '' : REDACTED;
    // redaction shortens the text, so more than `maxChars` is cleaned before the cut
    const window = text.slice(0, maxChars * 2 + (this.#needles[0]?.length ?? 0));
    const whole = complete && window.length === text.length;
    let clean = this.secrets(window);
    if (!whole) clean = this.#withoutPartialEnd(clean);
    for (const [pattern, replacement] of GENERIC) clean = clean.replace(pattern, replacement);
    return cleanText(clean, maxChars);
  }

  // The text was cut somewhere: an ending that begins a secret is removed.
  #withoutPartialEnd(text: string): string {
    const lower = text.toLowerCase();
    let cut = text.length;
    for (const needle of this.#needles) {
      const start = needle.toLowerCase();
      for (let length = Math.min(start.length - 1, lower.length); length > 0; length -= 1) {
        if (lower.endsWith(start.slice(0, length))) {
          cut = Math.min(cut, text.length - length);
          break;
        }
      }
    }
    return text.slice(0, cut);
  }
}
