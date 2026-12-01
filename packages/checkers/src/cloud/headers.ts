import type { Issue } from '@dozor/core/checks';

// A header of the check with the secret already put in by the caller.
export interface CheckHeader {
  readonly name: string;
  readonly value: string;
  // true: the value contains a secret and must not appear in any result
  readonly secret: boolean;
  // the secret itself when the value has something around it (a prefix)
  readonly secretValue?: string | undefined;
}

const MAX_HEADERS = 50;
// 50 headers with a name of 100, a prefix of 40 and a value of 4096 characters: what the contract accepts
export const MAX_HEADER_CHARS = MAX_HEADERS * (100 + 40 + 4096);
const MAX_NAME = 100;
const MAX_VALUE = 40 + 4096;

// Host belongs to the URL; the rest describe the connection and the framing, not the resource.
const FORBIDDEN: ReadonlySet<string> = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
  'transfer-encoding', 'content-length', 'upgrade', 'expect', 'http2-settings',
]);

// Their value is a secret even if the caller has not marked it.
const ALWAYS_SECRET = /^(?:authorization|cookie)$|token|secret|api-?key|passw|session|signature|credential/i;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const VALUE = /^[\t\x20-\x7e\xa0-\xff]*$/;

// `maxChars`: names and values together; how much the caller is ready to send (Q-53).
export function validateHeaders(headers: readonly CheckHeader[], maxChars: number): readonly Issue[] {
  if (!Array.isArray(headers)) return [{ key: 'checks.config.headers_invalid', params: {} }];
  if (headers.length > MAX_HEADERS) return [{ key: 'checks.config.headers_too_many', params: { max: MAX_HEADERS } }];
  const issues: Issue[] = [];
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
    if (typeof value !== 'string' || value.length > MAX_VALUE || !VALUE.test(value)) {
      issues.push({ key: 'checks.config.header_value_invalid', params });
    } else total += name.length + value.length;
    if (typeof secret !== 'boolean') issues.push({ key: 'checks.config.header_secret_flag_invalid', params });
  });
  // not(<=): NaN refuses too
  if (!(total <= maxChars)) issues.push({ key: 'checks.config.headers_too_long', params: { max: Number.isFinite(maxChars) ? maxChars : null } });
  return issues;
}

export const validUserAgent = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && VALUE.test(value);

export const secretValues = (headers: readonly CheckHeader[]): readonly string[] =>
  headers
    .filter((header) => header.secret || ALWAYS_SECRET.test(header.name))
    .flatMap(({ value, secretValue }) => (secretValue === undefined ? [value] : [value, secretValue]));
