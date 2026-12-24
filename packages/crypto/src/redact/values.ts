// Values that are recognisable without a name: tokens, hashes, keys, addresses. All patterns are bounded or linear.
import { endOfWord, type Scan } from './scan.ts';

const VALUE_PATTERNS: readonly RegExp[] = [
  // Tokens and secrets of this service: base62 (../tokens, Telegram and webhook secrets) and base64url (`dz_op_` operator
  // credentials, `dz_swsec_` status webhook secrets), whose bodies hold `-` and `_` anywhere, also first (T-477).
  /dz_[a-z]{2,10}_[A-Za-z0-9_-]{6,}/g,
  // Entries of ENCRYPTION_KEY.
  /:(?:active|decrypt):[A-Za-z0-9+/_-]{16,}={0,2}/g,
  // HTTP credentials.
  /\b(?:bearer|basic|negotiate|digest)[ \t]{1,8}[A-Za-z0-9._~+/=-]{6,}/gi,
  // JWT, also cut after the first part.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,4}/g,
  // Telegram bot tokens (also inside /bot<token>/method).
  /[0-9]{6,12}:[A-Za-z0-9_-]{30,}/g,
  // Password hashes: argon2, bcrypt, scrypt, crypt(3), Django, Werkzeug, SCRAM and LDAP forms.
  /\$(?:argon2[a-z]{1,2}|2[abxy]?|[1567y]|gy|s[01]|sm3|scrypt|pbkdf2[a-z0-9-]{0,16}|apr1|bcrypt[a-z0-9-]{0,16})\$[^\s"'`]{4,}/g,
  /\b(?:pbkdf2|scrypt|bcrypt|argon2|SCRAM-SHA)[A-Za-z0-9_:-]{0,48}\$[^\s"'`]{4,}/gi,
  /\{(?:SSHA|SHA|SMD5|MD5|CRYPT|PBKDF2|ARGON2)[A-Z0-9-]{0,16}\}[^\s"'`]{4,}/gi,
  /\bmd5[0-9a-f]{32}\b/g,
  // Cloud and SaaS keys with a fixed prefix.
  /(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|npm_|sk-|AIza|ya29\.|AGE-SECRET-KEY-1)[A-Za-z0-9_-]{10,}/g,
  /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}/g,
  /SG\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g,
  // Addresses of incoming webhooks: whoever knows the path may post.
  /(?:hooks\.slack\.com|discord(?:app)?\.com\/api|webhook\.office\.com|outlook\.office\.com)\/[^\s"'`<>]+/gi,
  /\/(?:web)?hooks?\/[A-Za-z0-9_/-]{16,}/gi,
];

const PRIVATE_KEY = /-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/** PuTTY keys have no END line. */
const PUTTY_KEY = /PuTTY-User-Key-File-|Private-Lines:/;

/** User info of a URL: from `://` to the last `@` before white space, because passwords contain `/`, `@`, `#` and quotes. */
function urlSpans(scan: Scan): Set<number> {
  const { text } = scan;
  const ends = new Set<number>();
  let from = text.indexOf('://');
  while (from !== -1) {
    const start = from + 3;
    const end = endOfWord(scan, start);
    const at = start + text.slice(start, end).lastIndexOf('@');
    // A file URL has no user info, and paths of packages contain `@`.
    const isFile = text.slice(Math.max(0, start - 7), start).toLowerCase() === 'file://';
    if (at > start && !isFile) {
      scan.add(start, at);
      ends.add(at);
    }
    from = text.indexOf('://', end);
  }
  return ends;
}

function isEmailChar(char: string): boolean {
  return char !== '' && !'"\'`<>()[],;:=@/\\'.includes(char) && char.trim() !== '';
}

/** Email addresses: a domain with a dot and a letter after it, so that `package@1.2.3` and `root@host` stay. */
function emailSpans(scan: Scan, userInfoEnds: ReadonlySet<number>): void {
  const { text } = scan;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    // The user info of a URL is hidden already, its host stays readable.
    if (userInfoEnds.has(at)) continue;
    let start = at;
    while (start > 0 && at - start < 128 && isEmailChar(text.charAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end - at < 254 && isEmailChar(text.charAt(end))) end += 1;
    scan.meter.tick(end - start);
    if (start < at && /\.\p{L}/u.test(text.slice(at, end))) scan.add(start, end);
  }
}

function privateKeySpans(scan: Scan): void {
  let open: number | null = null;
  for (const match of scan.match(PRIVATE_KEY)) {
    if (match[1] === 'BEGIN') {
      open ??= match.index;
    } else {
      // An END without a BEGIN: the text starts in the middle of a key.
      scan.add(open ?? 0, match.index + match[0].length);
      open = null;
    }
  }
  // Cut off in the middle: the rest is key material.
  if (open !== null) scan.add(open, scan.text.length);
  const putty = scan.text.search(PUTTY_KEY);
  if (putty !== -1) scan.add(putty, scan.text.length);
}

export type PemEvent = 'begin' | 'end';

/** Which marker of a private key comes last (`begin`: the key goes on in the next line or element). */
export function lastPemEvent(text: string): PemEvent | null {
  let last: PemEvent | null = null;
  for (const match of text.matchAll(PRIVATE_KEY)) last = match[1] === 'BEGIN' ? 'begin' : 'end';
  return last;
}

export function valueSpans(scan: Scan): void {
  emailSpans(scan, urlSpans(scan));
  for (const pattern of VALUE_PATTERNS) {
    for (const match of scan.match(pattern)) scan.add(match.index, match.index + match[0].length);
  }
  privateKeySpans(scan);
}
