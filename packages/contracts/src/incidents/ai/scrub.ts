// What may leave for a model (T-082, BUSINESS_LOGIC 11): free text of an incident (a note, a check error, a status page message, a title,
// a deploy version) is cleaned before it goes into a prompt. Removed: e-mail addresses, phone numbers, IPv4 and IPv6 addresses, credentials
// in URLs, query strings of URLs, values after words like "token" or "password", long opaque strings (keys, JWTs, hashes), control and
// bidi characters, lone surrogates. The text is cut to a bound FIRST, so no pattern ever runs over unbounded input (every pattern below is
// linear or bounded per position).
// What is sent: the names of services, checks and environments, as data of the incident. What is not: people (no names, ids, e-mails or
// phones of persons are put into the data at all, facts.ts; e-mails and phones inside free text are masked here). Q-13 grants nothing
// more, so addresses of hosts are masked too.
// Lengths are UTF-16 code units, as zod and the contracts count them; a cut never splits a surrogate pair.

/** UTF-16 units kept of one text before cleaning: the patterns run over at most this many characters. */
const RAW_CAP = 8_000;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
/** A high surrogate without its low half, or a low one without its high half: not valid text (jsonb and JSON writers refuse it). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;
/** URL credentials: scheme://user:pass@ -> scheme://[credentials]@ */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@?#]{1,256}@/gi;
/** URL query: everything after "?" up to a space or "#". */
const URL_QUERY = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s?#]{1,2048})\?[^\s#]{0,4096}/gi;
/** A value after a word that names a secret: `token=...`, `Authorization: Bearer ...`, `password: ...`. */
const NAMED_SECRET =
  /\b(bearer|basic|token|access_token|refresh_token|api[-_]?key|apikey|secret|password|passwd|pwd|authorization|x-api-key|cookie|session)(["']?\s*[:=]\s*["']?|\s+)(?!\[)[^\s"',;&]{3,512}/gi;
/** Long opaque strings: keys, JWT parts, hashes, base64 (32+ characters of a token alphabet). */
const OPAQUE = /[A-Za-z0-9_\-+/=.]{32,}/g;
/** International numbers (+7 999 123-45-67), Russian trunk format (8 (999) 123-45-67), and (999) 123-45-67. */
const PHONE_INTL = /\+\d[\d\s().-]{7,18}\d/g;
const PHONE_TRUNK = /(?<![\d.])8[\s(-]{0,2}\d{3}[\s)-]{0,2}\d{3}[\s-]?\d{2}[\s-]?\d{2}(?![\d.])/g;
const PHONE_PAREN = /\(\d{3}\)\s?\d{3}[\s-]?\d{2}[\s-]?\d{2}(?!\d)/g;
/**
 * IPv6 candidates: 2..7 colon-separated hex groups, optionally ending in a dotted IPv4 (::ffff:10.0.0.5). Kept as an address only when it
 * is one (a "::" or all eight groups, see ipv6), so times like 10:00:00 stay.
 */
const IPV6 = /(?<![\w:.])(?:[0-9A-Fa-f]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{1,4})?(?![\w:])/g;
/** Dotted IPv4 (four parts, each at most 255); a version like 1.4.2 has three and stays. */
const IPV4 = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g;

function ipv6(match: string): string {
  if (!/[0-9A-Fa-f]/.test(match)) return match;
  const colons = match.split(':').length - 1;
  const dotted = match.includes('.');
  return match.includes('::') || colons === 7 || (dotted && colons === 6) ? '[ip]' : match;
}

function ipv4(match: string): string {
  return match.split('.').every((part) => Number(part) <= 255) ? '[ip]' : match;
}

/** Cut to `max` UTF-16 units; a surrogate pair at the edge is dropped whole, never split. */
export function cutText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A free text made safe to send: cleaned, then cut to `max` UTF-16 units (with "…" when cut). Anything not a string is ''. */
export function scrub(value: unknown, max: number): string {
  if (typeof value !== 'string' || max <= 0) return '';
  let text = cutText(value, Math.min(RAW_CAP, Math.max(max * 2, max + 64)));
  text = text.replace(LONE_SURROGATE, '').replace(CONTROL, ' ');
  text = text.replace(URL_CREDENTIALS, '$1[credentials]@');
  text = text.replace(URL_QUERY, '$1?[query]');
  text = text.replace(EMAIL, '[email]');
  text = text.replace(NAMED_SECRET, '$1$2[secret]');
  text = text.replace(IPV6, ipv6);
  text = text.replace(IPV4, ipv4);
  text = text.replace(PHONE_INTL, '[phone]');
  text = text.replace(PHONE_TRUNK, '[phone]');
  text = text.replace(PHONE_PAREN, '[phone]');
  text = text.replace(OPAQUE, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[secret]' : m));
  text = text.replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${cutText(text, max - 1)}…`;
}

/** A short label (a service name, a model's line): control characters and lone surrogates out, cut; no other change. */
export function label(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return cutText(value.replace(LONE_SURROGATE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim(), max);
}
