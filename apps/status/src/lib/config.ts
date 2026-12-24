// Runtime settings of the status page server (no secrets: the public API needs no token).
//  - STATUS_API_URL (PROVISIONAL name, Q-24): origin of the Dozor API that serves the public status API, read by this server only
//    (never sent to the browser). Default: the API of a local dev stand (apps/api listens on 3000 by default).
// Read from process.env on every call, not from import.meta.env: Astro would inline the value at build time, and the same build must
// run against any API.
export const DEFAULT_API_URL = 'http://localhost:3000';

/** Q-68 (open): the public API is served under `/public/v1` (the contract) and `/api/public/v1` (landing); the contract wins here. */
export const PUBLIC_API_PREFIX = '/public/v1';

/** The landing and product site (footer "Работает на Dozor"); the production host fixed by the handoff (CONTEXT.md). */
export const DOZOR_SITE_URL = 'https://dozor.run';

export class ConfigError extends Error {}

/**
 * Public origin of this app (PROVISIONAL, Q-24): the same STATUS_PUBLIC_URL the API uses for the links of its mails. Used where the
 * page prints an absolute address (the RSS feed). Unset or not http(s): null, and the page prints a relative path instead. The
 * request's own origin is never used: without Astro's security.allowedDomains it is the server's (localhost behind a proxy).
 */
export function publicOrigin(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const raw = (env['STATUS_PUBLIC_URL'] ?? '').trim();
  if (raw === '') return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

/** The API origin without a trailing slash. A broken value is a configuration error, not a silent fallback. */
export function apiBaseUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const raw = (env['STATUS_API_URL'] ?? '').trim();
  if (raw === '') return DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('STATUS_API_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError('STATUS_API_URL must be http(s)');
  if (url.username !== '' || url.password !== '') throw new ConfigError('STATUS_API_URL must not carry credentials');
  if (url.search !== '' || url.hash !== '') throw new ConfigError('STATUS_API_URL must not carry a query or a fragment');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
