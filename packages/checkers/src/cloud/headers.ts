import type { Issue } from '@dozor/core/checks';

// A header of the check with the secret already put in by the caller.
export interface CheckHeader {
  readonly name: string;
  readonly value: string;
  // true: the value contains a secret and must not appear in any result
  readonly secret: boolean;
}

const MAX_HEADERS = 50;
const MAX_NAME = 128;
const MAX_VALUE = 4096;
const MAX_TOTAL = 8192;

// Host belongs to the URL; the rest describe the connection and the framing, not the resource.
const FORBIDDEN: ReadonlySet<string> = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
  'transfer-encoding', 'content-length', 'upgrade', 'expect', 'http2-settings',
  '__proto__', // not a header: assigned to an object it would be lost silently
]);

// Their value is a secret even if the caller has not marked it.
const ALWAYS_SECRET = /^(?:authorization|cookie)$|token|secret|api-?key|passw|session|signature|credential/i;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const VALUE = /^[\t\x20-\x7e\xa0-\xff]*$/;

export function validateHeaders(headers: readonly CheckHeader[]): readonly Issue[] {
  if (!Array.isArray(headers)) return [{ key: 'checks.config.headers_invalid', params: {} }];
  if (headers.length > MAX_HEADERS) return [{ key: 'checks.config.headers_too_many', params: { max: MAX_HEADERS } }];
  const issues: Issue[] = [];
  const seen = new Set<string>();
  let total = 0;
  headers.forEach((header: Partial<CheckHeader> | null, index) => {
    // the index, not the text: an invalid header may contain anything, also a secret
    const params = { index };
    const { name, value, secret } = header ?? {};
    if (typeof name !== 'string' || name.length > MAX_NAME || !TOKEN.test(name)) {
      issues.push({ key: 'checks.config.header_name_invalid', params });
      return;
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN.has(lower)) issues.push({ key: 'checks.config.header_forbidden', params });
    if (seen.has(lower)) issues.push({ key: 'checks.config.header_duplicate', params });
    seen.add(lower);
    if (typeof value !== 'string' || value.length > MAX_VALUE || !VALUE.test(value)) {
      issues.push({ key: 'checks.config.header_value_invalid', params });
    } else total += name.length + value.length;
    if (typeof secret !== 'boolean') issues.push({ key: 'checks.config.header_secret_flag_invalid', params });
  });
  if (total > MAX_TOTAL) issues.push({ key: 'checks.config.headers_too_long', params: { max: MAX_TOTAL } });
  return issues;
}

export const validUserAgent = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && VALUE.test(value);

export const secretValues = (headers: readonly CheckHeader[]): readonly string[] =>
  headers.filter((header) => header.secret || ALWAYS_SECRET.test(header.name)).map((header) => header.value);
