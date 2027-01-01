// What each error page is, apart from its words: the HTTP code in the footer, the tone of the bars and the picture.
// Pure data and arithmetic: no router, no fetch, no DOM (T-540 renders static pages from it on the server).

/** The ten pages of ERRORS.md. */
export const ERROR_PAGE_KINDS = ['notFound', 'forbidden', 'signedOut', 'gone', 'rateLimited', 'server', 'unavailable', 'maintenance', 'offline', 'update'] as const;
export type ErrorPageKind = (typeof ERROR_PAGE_KINDS)[number];

/**
 * The bars at the bottom (the last checks): `gap` one missing check (the address or the link is wrong), `bad` the last ones red (a real
 * failure), `warn` yellow (planned work), `off` the last ones gone (no link), `calm` all grey. Red only for a real failure (ERRORS.md).
 */
export type ErrorPageTone = 'calm' | 'gap' | 'bad' | 'warn' | 'off';

export const ERROR_PAGE_TONE: Readonly<Record<ErrorPageKind, ErrorPageTone>> = {
  notFound: 'gap',
  forbidden: 'calm',
  signedOut: 'calm',
  gone: 'gap',
  rateLimited: 'calm',
  server: 'bad',
  unavailable: 'bad',
  maintenance: 'warn',
  offline: 'off',
  update: 'calm',
};

/** The code in the footer ("Ошибка 404"); maintenance, offline and update have none (the mockup leaves the place empty). */
export const ERROR_PAGE_CODE: Readonly<Record<ErrorPageKind, number | null>> = {
  notFound: 404,
  forbidden: 403,
  signedOut: 401,
  gone: 410,
  rateLimited: 429,
  server: 500,
  unavailable: 503,
  maintenance: null,
  offline: null,
  update: null,
};

/** 503 checks by itself every 10 s; after five failures every 30 s (ERRORS.md "Поведение"). */
export const RETRY_FAST_SECONDS = 10;
export const RETRY_SLOW_SECONDS = 30;
export const RETRY_FAST_ATTEMPTS = 5;

/** Seconds until the next automatic check after `failures` failed ones. */
export function retryDelaySeconds(failures: number): number {
  return failures < RETRY_FAST_ATTEMPTS ? RETRY_FAST_SECONDS : RETRY_SLOW_SECONDS;
}

/** The countdown as the mockup writes it: `0:20`, `1:05`. Negative and fractional values are clamped to whole seconds. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Longest wait a `Retry-After` may ask for on the page; a larger one is cut (a broken header must not lock the button for a day). */
export const MAX_RETRY_AFTER_SECONDS = 3600;
/** Wait when `Retry-After` is missing or unreadable. */
export const DEFAULT_RETRY_AFTER_SECONDS = 20;

/**
 * Seconds to wait from a `Retry-After` header: a number of seconds or an HTTP date (RFC 9110). Missing or unreadable: the default;
 * at least 1 s, at most MAX_RETRY_AFTER_SECONDS.
 */
export function parseRetryAfter(header: string | null | undefined, now: number = Date.now()): number {
  const value = header?.trim() ?? '';
  let seconds = DEFAULT_RETRY_AFTER_SECONDS;
  if (/^\d+$/.test(value)) seconds = Number(value);
  else if (value !== '') {
    const at = Date.parse(value);
    if (!Number.isNaN(at)) seconds = Math.ceil((at - now) / 1000);
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, seconds));
}

/** Puts values into a text of the table: `fill('через {t}', { t: '0:10' })`. Unknown placeholders stay as they are. */
export function fill(text: string, values: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}
