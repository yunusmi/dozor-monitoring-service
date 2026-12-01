// Base URL of a service in an environment, endpoint address join, hosts for automatic SSL checks.
// Only the global URL is used (Node and browsers); no I/O, no name resolution: whether a name or an IP address may
// be requested at all (SSRF) is decided by the checker at the moment of the request, not here.

import { encodeInvisible, hasControlCharacters, hasInvisibleCharacters, trimSpaces } from './text.ts';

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
  /** ASCII (punycode) lower-case host without a trailing dot; an IPv6 literal keeps its brackets. */
  readonly host: string;
  /** Explicit port or the default of the scheme. */
  readonly port: number;
}

export type BaseUrlResult =
  | { readonly ok: true; readonly value: ParsedBaseUrl }
  | { readonly ok: false; readonly error: BaseUrlProblem };

/** Where the checks of the address run from. */
export type CheckVia = 'cloud' | 'agent';

export interface BaseUrlOptions {
  /**
   * http:// and IP literals are accepted only for checks that run through an agent (Q-39). Anything but 'agent' is
   * treated as the cloud. An address used by both kinds of checks is validated as 'cloud'.
   * This is about the form of the address only; private ranges and SSRF are the checker's decision.
   */
  readonly via: CheckVia;
  /** Onboarding ("Первые сервисы") is https only, also through an agent. Anything but `false` counts as onboarding. */
  readonly onboarding: boolean;
  /** May host labels contain `_` (internal names such as `my_service`)? Asked of the caller, no default. */
  readonly allowUnderscoreHosts: boolean;
}

const HTTPS_REQUIRED_TEXT = 'нужен https';

const ASCII_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ASCII_LABEL_UNDERSCORE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6 = /^\[[0-9a-f:.]+\]$/;
const AUTHORITY = /^[a-zA-Z][a-zA-Z0-9+.-]*:[/]{2}([^/?#]*)/;
const MAX_LABEL_LENGTH = 63;

/** True for a host in the form the URL parser gives it: `10.0.0.1`, `[::1]`. */
export function isIpLiteral(host: string): boolean {
  return IPV4.test(host) || IPV6.test(host);
}

/** Dot-separated labels of letters, digits and hyphens (`_` when allowed), no label starts or ends with a hyphen. */
export function isHostName(host: string, allowUnderscore: boolean): boolean {
  if (host.length > MAX_HOST_LENGTH) return false;
  const label = allowUnderscore === true ? ASCII_LABEL_UNDERSCORE : ASCII_LABEL;
  return host.split('.').every((l) => l.length <= MAX_LABEL_LENGTH && label.test(l));
}

function fail(code: BaseUrlError, message: string = code): BaseUrlResult {
  return { ok: false, error: { code, message } };
}

/**
 * Parses an address into a URL only when its text is unambiguous: scheme followed by `//`, no spaces, control
 * or invisible characters, no backslashes (the URL parser would silently "fix" them into something else),
 * no percent-encoding in the host (the parser would decode it, also into invisible characters).
 */
export function parseStrictUrl(raw: string): URL | null {
  if (raw.length > MAX_URL_LENGTH) return null;
  if (hasInvisibleCharacters(raw) || raw.includes(' ') || raw.includes('\\')) return null;
  const authority = AUTHORITY.exec(raw)?.[1];
  if (authority === undefined || authority.slice(authority.lastIndexOf('@') + 1).includes('%')) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

// Percent-encoded C1 control characters: the UTF-8 pair C2 80 .. C2 9F, seen one byte per character.
const ENCODED_C1 = /\u00c2[\u0080-\u009f]/;

/**
 * Whether a path, decoded as many times as it can be, has a `.` or `..` segment, NUL or another control character,
 * or a backslash. `%2F` and every other encoded character are fine. Each round shortens the text, so it ends.
 */
function hasUnsafeSegments(path: string): boolean {
  let text = path;
  for (;;) {
    if (/[\u0000-\u001f\u007f\\]/.test(text) || ENCODED_C1.test(text)) return true;
    if (text.split('/').some((seg) => seg === '.' || seg === '..')) return true;
    // Byte by byte: all the characters looked for are ASCII (C1 is handled above), malformed sequences are harmless.
    const next = text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === text) return false;
    text = next;
  }
}

/**
 * An https base URL (http and IP literals only through an agent, `_` in the host only when allowed) without credentials,
 * query or fragment. `http://` -> "нужен https" (O3).
 */
export function parseBaseUrl(input: string, options: BaseUrlOptions): BaseUrlResult {
  const raw = trimSpaces(input);
  if (raw === '') return fail('base_url_empty');
  if (raw.length > MAX_URL_LENGTH) return fail('base_url_too_long');
  const u = parseStrictUrl(raw);
  if (u === null) return fail('base_url_invalid');
  const scheme = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : null;
  if (scheme === null) return fail('base_url_scheme_unsupported');
  const agent = options.via === 'agent';
  if (scheme === 'http' && !(agent && options.onboarding === false)) return fail('base_url_https_required', HTTPS_REQUIRED_TEXT);
  if (u.username !== '' || u.password !== '') return fail('base_url_has_credentials');
  if (isIpLiteral(u.hostname)) {
    if (!agent) return fail('base_url_ip_literal');
  } else if (!isHostName(u.hostname, options.allowUnderscoreHosts)) {
    // Also empty hosts, a trailing dot, `*` and labels that start or end with a hyphen.
    return fail('base_url_invalid');
  }
  if (u.port === '0') return fail('base_url_invalid_port');
  if (raw.includes('?') || raw.includes('#')) {
    return fail('base_url_has_query_or_fragment');
  }
  // The parser has already resolved plain and encoded dot segments; these are the ones it leaves in place.
  if (hasUnsafeSegments(u.pathname)) return fail('base_url_invalid');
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

/**
 * Endpoint address = base URL + path. The path must start with "/" and is appended, never replaces the base path.
 * Path: no spaces, invisible characters or `#`, no segments that decode to `.` or `..`, no NUL, control characters
 * or backslashes (also encoded, any number of times); `%2F` inside a segment is legitimate.
 * Query (after the first `?`): everything except control characters and `#`; spaces and invisible characters are
 * returned percent-encoded, the rest as typed.
 */
export function joinEndpointUrl(baseUrl: string, path: string, options: BaseUrlOptions): JoinResult {
  const base = parseBaseUrl(baseUrl, options);
  if (!base.ok) return { ok: false, error: base.error.code };
  if (!path.startsWith('/')) return { ok: false, error: 'endpoint_path_must_start_with_slash' };
  if (path.length > MAX_URL_LENGTH || hasControlCharacters(path) || path.includes('#')) {
    return { ok: false, error: 'endpoint_path_invalid' };
  }
  const mark = path.indexOf('?');
  const pathOnly = mark < 0 ? path : path.slice(0, mark);
  const query = mark < 0 ? '' : path.slice(mark);
  if (pathOnly.includes(' ') || hasInvisibleCharacters(pathOnly) || hasUnsafeSegments(pathOnly)) {
    return { ok: false, error: 'endpoint_path_invalid' };
  }
  return { ok: true, url: `${base.value.url}${pathOnly}${encodeInvisible(query)}` };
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
 * Pass the base URLs of enabled service environments; invalid and http addresses are reported, not guessed,
 * IP literals and `_` in host names follow the same rules as base URLs.
 */
export function sslCheckHosts(baseUrls: readonly string[], options: Omit<BaseUrlOptions, 'onboarding'>): {
  readonly hosts: readonly SslHost[];
  readonly skipped: readonly SkippedBaseUrl[];
} {
  const seen = new Set<string>();
  const hosts: SslHost[] = [];
  const skipped: SkippedBaseUrl[] = [];
  for (const input of baseUrls) {
    // There is no certificate behind http: the strict rule of onboarding refuses it also for an agent.
    const parsed = parseBaseUrl(input, { ...options, onboarding: true });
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
