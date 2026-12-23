// What may leave for a model (T-082, BUSINESS_LOGIC 11): free text of an incident (a note, a check error, a status page message, a title)
// is cleaned before it goes into a prompt. Removed: e-mail addresses, phone numbers, credentials in URLs, query strings of URLs, values
// after words like "token" or "password", long opaque strings (keys, JWTs, hashes), control and bidi characters. The text is cut to a
// bound FIRST, so no pattern ever runs over unbounded input (every pattern below is linear or bounded per position).
// Names stay: the owner allows names or roles (Q-13); ids of people are never put into the data at all (facts.ts).

/** Code points kept of one text before cleaning: the patterns run over at most this many characters. */
const RAW_CAP = 8_000;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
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

function cut(text: string, max: number): string {
  // Code points, so a surrogate pair is never split.
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count === max) return text.slice(0, end);
    count += 1;
    end += ch.length;
  }
  return text;
}

/** A free text made safe to send: cleaned, then cut to `max` code points (with "…" when cut). Anything not a string is ''. */
export function scrub(value: unknown, max: number): string {
  if (typeof value !== 'string' || max <= 0) return '';
  let text = cut(value, Math.min(RAW_CAP, Math.max(max * 2, max + 64)));
  text = text.replace(CONTROL, ' ');
  text = text.replace(URL_CREDENTIALS, '$1[credentials]@');
  text = text.replace(URL_QUERY, '$1?[query]');
  text = text.replace(EMAIL, '[email]');
  text = text.replace(NAMED_SECRET, '$1$2[secret]');
  text = text.replace(PHONE_INTL, '[phone]');
  text = text.replace(PHONE_TRUNK, '[phone]');
  text = text.replace(PHONE_PAREN, '[phone]');
  text = text.replace(OPAQUE, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[secret]' : m));
  text = text.replace(/\s+/g, ' ').trim();
  const out = cut(text, max);
  return out.length < text.length ? `${cut(out, Math.max(0, max - 1))}…` : out;
}

/** A short label (a service name, a version): control characters out, cut; no other change (it is a name, not free text). */
export function label(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return cut(value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim(), max);
}
