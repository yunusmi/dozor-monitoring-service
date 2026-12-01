// Typed failure of a check run. The message is the code: texts of servers and of the operating system never get into it.
export type Params = Readonly<Record<string, string | number | boolean | null>>;

export type FailureCode =
  | 'aborted'
  | 'address_unavailable'
  | 'auth_failed'
  | 'bad_response'
  | 'config_invalid'
  | 'connection_closed'
  | 'connection_refused'
  | 'connect_failed'
  | 'forbidden'
  | 'http_status'
  | 'internal_error'
  | 'list_expired'
  | 'options_invalid'
  | 'plaintext_refused'
  | 'redirect_refused'
  | 'secret_missing'
  | 'timeout'
  | 'tls_failed'
  | 'tls_verify_failed'
  | 'too_large'
  | 'unreachable'
  | 'unsupported';

/** Nothing was learned about the target: the check, the caller or a limit of the checker is the reason, not the target. */
const NO_DATA_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  'aborted',
  'config_invalid',
  'internal_error',
  'list_expired',
  'options_invalid',
  'plaintext_refused',
  'secret_missing',
  'too_large',
  'unsupported',
]);

export class CheckFailure extends Error {
  readonly code: FailureCode;
  readonly params: Params;

  constructor(code: FailureCode, params: Params = {}) {
    super(code);
    this.name = 'CheckFailure';
    this.code = code;
    this.params = params;
  }

  get isNoData(): boolean {
    return NO_DATA_CODES.has(this.code);
  }
}

/** Any thrown value as a CheckFailure; an unknown one becomes `internal_error` without its text. */
export function toFailure(error: unknown): CheckFailure {
  return error instanceof CheckFailure ? error : new CheckFailure('internal_error');
}

const VERIFY_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_REJECTED',
  'CERT_UNTRUSTED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_CHAIN_TOO_LONG',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** Error of a socket or of node:http, by its code only. */
export function networkFailure(error: unknown): CheckFailure {
  if (error instanceof CheckFailure) return error;
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (VERIFY_CODES.has(code)) return new CheckFailure('tls_verify_failed');
  if (code === 'ECONNREFUSED') return new CheckFailure('connection_refused');
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EADDRNOTAVAIL') return new CheckFailure('unreachable');
  if (code === 'ETIMEDOUT') return new CheckFailure('timeout');
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE') return new CheckFailure('connection_closed');
  if (code === 'HPE_HEADER_OVERFLOW') return new CheckFailure('too_large');
  if (code.startsWith('ERR_SSL_') || code.startsWith('ERR_TLS_') || code === 'EPROTO') return new CheckFailure('tls_failed');
  if (code.startsWith('HPE_') || code.startsWith('ERR_HTTP_')) return new CheckFailure('bad_response');
  return new CheckFailure('connect_failed');
}
