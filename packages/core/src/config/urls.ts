// Base URL of a service in an environment, endpoint address join, hosts for automatic SSL checks.
// Only the global URL is used (Node and browsers); no I/O, no name resolution (SSRF checks live elsewhere).

export type BaseUrlError =
  | 'base_url_empty'
  | 'base_url_invalid'
  | 'base_url_scheme_unsupported'
  | 'base_url_https_required'
  | 'base_url_has_credentials'
  | 'base_url_has_query_or_fragment';

export interface BaseUrlProblem {
  readonly code: BaseUrlError;
  /** Literal error text from the spec (README "Формы и валидация"); other codes are i18n keys. */
  readonly message: string;
}

export interface ParsedBaseUrl {
  /** Normalised without a trailing slash: `https://host:8443/prefix`. */
  readonly url: string;
  readonly host: string;
  /** Explicit port or the https default. */
  readonly port: number;
}

export type BaseUrlResult =
  | { readonly ok: true; readonly value: ParsedBaseUrl }
  | { readonly ok: false; readonly error: BaseUrlProblem };

const HTTPS_REQUIRED_TEXT = 'нужен https';

function fail(code: BaseUrlError, message: string = code): BaseUrlResult {
  return { ok: false, error: { code, message } };
}

/** Only an https base URL without credentials, query or fragment is accepted. `http://` -> "нужен https" (O3). */
export function parseBaseUrl(input: string): BaseUrlResult {
  const raw = input.trim();
  if (raw === '') return fail('base_url_empty');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail('base_url_invalid');
  }
  if (u.protocol === 'http:') return fail('base_url_https_required', HTTPS_REQUIRED_TEXT);
  if (u.protocol !== 'https:') return fail('base_url_scheme_unsupported');
  if (u.hostname === '') return fail('base_url_invalid');
  if (u.username !== '' || u.password !== '') return fail('base_url_has_credentials');
  if (u.search !== '' || u.hash !== '' || raw.includes('?') || raw.includes('#')) {
    return fail('base_url_has_query_or_fragment');
  }
  const path = u.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    value: {
      url: `${u.protocol}//${u.host}${path}`,
      host: u.hostname,
      port: u.port === '' ? 443 : Number(u.port),
    },
  };
}

export type JoinError = 'endpoint_path_must_start_with_slash' | 'endpoint_path_invalid';

export type JoinResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: BaseUrlError | JoinError };

/** Endpoint address = base URL + path. The path must start with "/" and is appended, never replaces the base path. */
export function joinEndpointUrl(baseUrl: string, path: string): JoinResult {
  const base = parseBaseUrl(baseUrl);
  if (!base.ok) return { ok: false, error: base.error.code };
  if (!path.startsWith('/')) return { ok: false, error: 'endpoint_path_must_start_with_slash' };
  // Whitespace and control characters would make the address ambiguous.
  if (/[\s\u0000-\u001f\u007f\\]/.test(path)) return { ok: false, error: 'endpoint_path_invalid' };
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
 * Pass the base URLs of enabled service environments; invalid and http addresses are reported, not guessed.
 */
export function sslCheckHosts(baseUrls: readonly string[]): {
  readonly hosts: readonly SslHost[];
  readonly skipped: readonly SkippedBaseUrl[];
} {
  const seen = new Set<string>();
  const hosts: SslHost[] = [];
  const skipped: SkippedBaseUrl[] = [];
  for (const input of baseUrls) {
    const parsed = parseBaseUrl(input);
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
