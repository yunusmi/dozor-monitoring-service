import { KNOWN_ERROR_CODES, type KnownErrorCode } from './contracts';

/** `unknown_code`: the server sent a code this client does not know (a newer server); the HTTP status still tells the class. */
export type ApiErrorCode = KnownErrorCode | 'unknown_code' | 'invalid_response';

/** The server answered with an error. Clients switch on `code`, never on `message`. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly field: string | undefined;
  /** The code exactly as sent (for logs), when it is not in the known list. */
  readonly rawCode: string | undefined;

  constructor(init: { code: ApiErrorCode; status: number; message: string; field?: string | undefined; rawCode?: string | undefined }) {
    super(init.message);
    this.name = 'ApiError';
    this.code = init.code;
    this.status = init.status;
    this.field = init.field;
    this.rawCode = init.rawCode;
  }
}

/** The request never got an answer: offline, DNS, connection reset, CORS. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('network error', { cause });
    this.name = 'NetworkError';
  }
}

/** Own timeout elapsed (the caller did not abort). */
export class TimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs} ms`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** The caller aborted the request (navigation, unmount). Not a failure to show. */
export class AbortedError extends Error {
  constructor() {
    super('request aborted');
    this.name = 'AbortedError';
  }
}

export function isApiError(error: unknown, code?: ApiErrorCode): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}

export function isAbort(error: unknown): boolean {
  return error instanceof AbortedError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownCode(raw: string): raw is KnownErrorCode {
  return KNOWN_ERROR_CODES.includes(raw);
}

/** Builds an ApiError from the status and the parsed body `{error:{code,message,field?}}`; a malformed body still gives a typed error. */
export function apiErrorFrom(status: number, body: unknown): ApiError {
  const err = isRecord(body) ? body['error'] : undefined;
  if (!isRecord(err) || typeof err['code'] !== 'string') {
    return new ApiError({ code: status === 401 ? 'unauthenticated' : 'invalid_response', status, message: `HTTP ${status}` });
  }
  const raw = err['code'];
  const message = typeof err['message'] === 'string' ? err['message'].slice(0, 1000) : `HTTP ${status}`;
  const field = typeof err['field'] === 'string' ? err['field'].slice(0, 200) : undefined;
  const known = isKnownCode(raw);
  return new ApiError({
    code: isKnownCode(raw) ? raw : 'unknown_code',
    status,
    message,
    field,
    rawCode: known ? undefined : raw.slice(0, 64),
  });
}

/** Retrying makes sense for transient failures only; 4xx (except 429 and 408) never gets better by repeating. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof NetworkError || error instanceof TimeoutError) return true;
  if (error instanceof ApiError) return error.status >= 500 || error.status === 429 || error.status === 408;
  return false;
}
