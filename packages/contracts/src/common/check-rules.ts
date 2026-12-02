// Rules of check configs that are not a plain type: headers, JSON paths, URL paths, CIDR blocks, secret formats.
// The aim of each: a value that is saved can be run. Copies of rules of @dozor/core (the contracts run in the browser
// and import no domain); the tests compare them with core on shared cases.

/** C0, DEL and C1 control characters. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
export const hasControl = (s: string): boolean => CONTROL.test(s);

// ---- HTTP headers ----
/**
 * Headers a check must not set: the HTTP client owns them (the message framing, the connection, the target host), so a
 * saved value would be dropped, would break the request, or would make a request smuggling vector.
 */
export const FORBIDDEN_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'http2-settings',
] as const;
export const isForbiddenHeader = (name: string): boolean => (FORBIDDEN_HEADERS as readonly string[]).includes(name.toLowerCase());
/** A header value as HTTP/1.1 can send it: printable ASCII and latin-1 (U+00A0-U+00FF); no control character, tab included. */
export const isHeaderText = (value: string): boolean => /^[\u0020-\u007e\u00a0-\u00ff]*$/.test(value);

// ---- JSON path: the grammar of @dozor/core/checks (parseJsonPath), at most 256 characters ----
export const MAX_JSON_PATH_LENGTH = 256;
const MAX_JSON_PATH_SEGMENTS = 32;
const JP_NAME = /^[A-Za-z_][A-Za-z0-9_-]*/;
const JP_INDEX = /^\[(0|[1-9]\d{0,8})\]/;
const JP_QUOTED = /^\[(?:'([^'\\]*)'|"([^"\\]*)")\]/;

export function isValidJsonPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_JSON_PATH_LENGTH) return false;
  let rest: string;
  if (path.startsWith('$')) rest = path.slice(1);
  else if (path === 'body' || path.startsWith('body.') || path.startsWith('body[')) rest = path.slice(4);
  else return false;
  let segments = 0;
  while (rest.length > 0) {
    if (segments >= MAX_JSON_PATH_SEGMENTS) return false;
    if (rest.startsWith('.')) {
      const m = JP_NAME.exec(rest.slice(1));
      if (m === null) return false;
      rest = rest.slice(1 + m[0].length);
    } else if (rest.startsWith('[')) {
      const idx = JP_INDEX.exec(rest);
      const quoted = JP_QUOTED.exec(rest);
      if (idx !== null) rest = rest.slice(idx[0].length);
      else if (quoted !== null) rest = rest.slice(quoted[0].length);
      else return false;
    } else return false;
    segments += 1;
  }
  return true;
}

// ---- URL path: no `.` or `..` segment, however many times it is percent-encoded ----
const ENCODED_C1 = /\u00c2[\u0080-\u009f]/;
/**
 * Whether a path, decoded as many times as it can be, has a `.` or `..` segment, NUL or another control character, or a
 * backslash. `%2F` and every other encoded character are fine. Each round shortens the text, so it ends.
 */
export function hasUnsafeSegments(path: string): boolean {
  let current = path;
  for (;;) {
    if (/[\u0000-\u001f\u007f\\]/.test(current) || ENCODED_C1.test(current)) return true;
    if (current.split('/').some((seg) => seg === '.' || seg === '..')) return true;
    const next = current.replace(/%([0-9a-fA-F]{2})/g, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === current) return false;
    current = next;
  }
}

// ---- CIDR ----
function parseIpv4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

function parseIpv6(text: string): bigint | null {
  if (text.includes(':::') || !/^[0-9A-Fa-f:]+$/.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string): string[] | null => {
    if (part === '') return [];
    const list = part.split(':');
    return list.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g)) ? list : null;
  };
  const left = groups(halves[0] ?? '');
  const right = halves.length === 2 ? groups(halves[1] ?? '') : [];
  if (left === null || right === null) return null;
  let all: string[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null; // `::` stands for at least one group
    all = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  } else {
    all = left;
    if (all.length !== 8) return null;
  }
  let value = 0n;
  for (const g of all) value = (value << 16n) | BigInt(Number.parseInt(g, 16));
  return value;
}

/** A CIDR block of the given family with a prefix and no host bits (`10.0.0.0/8` yes, `10.0.0.1/8` no). */
export function isCidr(text: string, family: 4 | 6): boolean {
  const slash = text.indexOf('/');
  if (slash <= 0 || text.indexOf('/', slash + 1) >= 0) return false;
  const address = text.slice(0, slash);
  const prefixText = text.slice(slash + 1);
  const bits = family === 4 ? 32 : 128;
  if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixText) || Number(prefixText) > bits) return false;
  const value = family === 4 ? parseIpv4(address) : parseIpv6(address);
  if (value === null) return false;
  const hostBits = BigInt(bits - Number(prefixText));
  return (value & ((1n << hostBits) - 1n)) === 0n;
}

// ---- secret value formats ----
/**
 * A secret of the type `login` holds `username:password`. The user name is everything before the FIRST colon, so a user
 * name cannot hold one (RabbitMQ basic auth could not carry it); both parts are non-empty, the user name has no control
 * character. A value that does not fit is refused when the secret is saved, not when a check fails to run.
 */
export function parseLoginSecret(value: string): { readonly username: string; readonly password: string } | null {
  const colon = value.indexOf(':');
  if (colon <= 0 || colon === value.length - 1) return null;
  const username = value.slice(0, colon);
  if (hasControl(username)) return null;
  return { username, password: value.slice(colon + 1) };
}
