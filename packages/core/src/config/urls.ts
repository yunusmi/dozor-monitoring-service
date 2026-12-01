// Base URL of a service in an environment, endpoint address join, hosts for automatic SSL checks.
// Only the global URL is used (Node and browsers); no I/O, no name resolution (SSRF checks live elsewhere).

export const MAX_URL_LENGTH = 2048;
export const MAX_HOST_LENGTH = 253;

export type BaseUrlError =
  | 'base_url_empty'
  | 'base_url_too_long'
  | 'base_url_invalid'
  | 'base_url_invalid_port'
  | 'base_url_scheme_unsupported'
  | 'base_url_https_required'
  | 'base_url_has_credentials'
  | 'base_url_ip_literal'
  | 'base_url_has_query_or_fragment';

export interface BaseUrlProblem {
  readonly code: BaseUrlError;
  /** Literal error text from the spec (README "Формы и валидация"); other codes are i18n keys. */
  readonly message: string;
}

export interface ParsedBaseUrl {
  /** Normalised without a trailing slash: `https://host:8443/prefix`. */
  readonly url: string;
  readonly scheme: 'https' | 'http';
  /** ASCII (punycode) lower-case host without a trailing dot. */
  readonly host: string;
  /** Explicit port or the default of the scheme. */
  readonly port: number;
}

export type BaseUrlResult =
  | { readonly ok: true; readonly value: ParsedBaseUrl }
  | { readonly ok: false; readonly error: BaseUrlProblem };

export interface BaseUrlOptions {
  /**
   * Q-39: are http base URLs allowed outside onboarding? Asked of the caller, no default.
   * Onboarding ("Первые сервисы") is always https only: pass false there.
   */
  readonly allowHttp: boolean;
}

const HTTPS_REQUIRED_TEXT = 'нужен https';

// Invisible and direction-changing characters make a host look like another one.
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿­]/;
const CONTROL_OR_SPACE = /[\u0000- \u007f-\u009f]/;
const ASCII_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SCHEME_AND_SLASHES = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export function hasInvisibleCharacters(s: string): boolean {
  return INVISIBLE.test(s);
}

function fail(code: BaseUrlError, message: string = code): BaseUrlResult {
  return { ok: false, error: { code, message } };
}

/**
 * Parses an address into a URL only when its text is unambiguous: scheme followed by `//`, no spaces, control
 * or invisible characters, no backslashes (the URL parser would silently "fix" them into something else).
 */
export function parseStrictUrl(raw: string): URL | null {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (CONTROL_OR_SPACE.test(raw) || INVISIBLE.test(raw) || raw.includes('\\')) return null;
  if (!SCHEME_AND_SLASHES.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** An https base URL (http only when the caller allows it) without credentials, query or fragment. `http://` -> "нужен https" (O3). */
export function parseBaseUrl(input: string, options: BaseUrlOptions): BaseUrlResult {
  const raw = input.trim();
  if (raw === '') return fail('base_url_empty');
  if (raw.length > MAX_URL_LENGTH) return fail('base_url_too_long');
  const u = parseStrictUrl(raw);
  if (u === null) return fail('base_url_invalid');
  const scheme = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : null;
  if (scheme === null) return fail('base_url_scheme_unsupported');
  if (scheme === 'http' && !options.allowHttp) return fail('base_url_https_required', HTTPS_REQUIRED_TEXT);
  if (u.username !== '' || u.password !== '') return fail('base_url_has_credentials');
  if (u.hostname.startsWith('[') || IPV4.test(u.hostname)) return fail('base_url_ip_literal');
  // Excludes empty hosts, a trailing dot, `*` and anything else outside letters, digits, hyphens and dots.
  if (u.hostname.length > MAX_HOST_LENGTH || !ASCII_HOST.test(u.hostname) || u.hostname.split('.').some((l) => l.length > 63)) {
    return fail('base_url_invalid');
  }
  if (u.port === '0') return fail('base_url_invalid_port');
  if (u.search !== '' || u.hash !== '' || raw.includes('?') || raw.includes('#')) {
    return fail('base_url_has_query_or_fragment');
  }
  const path = u.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    value: {
      url: `${u.protocol}//${u.host}${path}`,
      scheme,
      host: u.hostname,
      port: u.port === '' ? (scheme === 'https' ? 443 : 80) : Number(u.port),
    },
  };
}

export type JoinError = 'endpoint_path_must_start_with_slash' | 'endpoint_path_invalid';

export type JoinResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: BaseUrlError | JoinError };

// Encoded dots, slashes, backslashes and NUL: `%2e%2e`, `%2f`, `%5c`, `%00` in any case.
const ENCODED_TRICKS = /%(?:2e|2f|5c|00)/i;

/**
 * Endpoint address = base URL + path. The path must start with "/" and is appended, never replaces the base path.
 * `.` and `..` segments (also encoded), `#`, NUL, backslashes, whitespace and control characters are refused.
 */
export function joinEndpointUrl(baseUrl: string, path: string, options: BaseUrlOptions): JoinResult {
  const base = parseBaseUrl(baseUrl, options);
  if (!base.ok) return { ok: false, error: base.error.code };
  if (!path.startsWith('/')) return { ok: false, error: 'endpoint_path_must_start_with_slash' };
  if (path.length > MAX_URL_LENGTH || CONTROL_OR_SPACE.test(path) || INVISIBLE.test(path)) {
    return { ok: false, error: 'endpoint_path_invalid' };
  }
  if (path.includes('\\') || path.includes('#') || ENCODED_TRICKS.test(path)) return { ok: false, error: 'endpoint_path_invalid' };
  const pathOnly = path.split('?', 1)[0] ?? '';
  if (pathOnly.split('/').some((seg) => seg === '.' || seg === '..')) return { ok: false, error: 'endpoint_path_invalid' };
  return { ok: true, url: `${base.value.url}${path}` };
}

export interface SslHost {
  readonly host: string;
  readonly port: number;
}

export interface SkippedBaseUrl {
  readonly input: string;
  readonly reason: BaseUrlError;
}

/**
 * One SSL check per unique https host (a different port is a different certificate, so it counts separately).
 * Pass the base URLs of enabled service environments; invalid, http and IP addresses are reported, not guessed.
 */
export function sslCheckHosts(baseUrls: readonly string[]): {
  readonly hosts: readonly SslHost[];
  readonly skipped: readonly SkippedBaseUrl[];
} {
  const seen = new Set<string>();
  const hosts: SslHost[] = [];
  const skipped: SkippedBaseUrl[] = [];
  for (const input of baseUrls) {
    const parsed = parseBaseUrl(input, { allowHttp: false });
    if (!parsed.ok) {
      skipped.push({ input, reason: parsed.error.code });
      continue;
    }
    const key = `${parsed.value.host}:${parsed.value.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hosts.push({ host: parsed.value.host, port: parsed.value.port });
  }
  return { hosts, skipped };
}
