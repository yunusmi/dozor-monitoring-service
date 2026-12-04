// The one error class of the API and the one place that turns any failure into `{error:{code,message,field?}}`.
// A message is a short English text for developers; clients switch on `code` (contracts) and translate it themselves.
import { HttpException } from '@nestjs/common';
import { ERROR_CODES, type ErrorCode, type ErrorResponse } from '@dozor/contracts/common';
import { DbError } from '@dozor/database/client';

/** The HTTP status of every code. A handler may pass another one explicitly (`new ApiError(code, msg, { status })`). */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  validation_failed: 400,
  unauthenticated: 401,
  forbidden: 403,
  insufficient_scope: 403,
  env_scope_denied: 403,
  not_found: 404,
  conflict: 409,
  idempotency_conflict: 409,
  idempotency_in_progress: 409,
  rate_limited: 429,
  payload_too_large: 413,
  mfa_required: 401,
  invalid_code: 400,
  code_expired: 400,
  account_locked: 423,
  email_not_verified: 403,
  email_taken: 409,
  password_weak: 400,
  password_leaked: 400,
  invalid_credentials: 401,
  token_invalid: 401,
  token_expired: 401,
  slug_taken: 409,
  slug_reserved: 409,
  domain_not_verified: 409,
  limit_reached: 409,
  target_blocked: 422,
  dependency_cycle: 409,
  invalid_state: 409,
  region_mismatch: 409,
  unsupported: 415,
  unavailable: 503,
  internal: 500,
};

const MAX_MESSAGE = 1000;
const MAX_FIELD = 200;

export interface ApiErrorOptions {
  /** Dotted path of the request field the error is about (`body.name`, `query.limit`, `header.idempotency-key`). */
  readonly field?: string;
  readonly status?: number;
  /** Extra response headers (Retry-After). */
  readonly headers?: Readonly<Record<string, string>>;
}

/** The typed error of the API. Its message reaches the client: never put a value of the request or a secret into it. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly code: ErrorCode;
  readonly status: number;
  readonly field: string | undefined;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ErrorCode, message: string, options: ApiErrorOptions = {}) {
    super(message);
    this.code = code;
    this.status = options.status ?? ERROR_STATUS[code];
    this.field = options.field;
    this.headers = options.headers ?? {};
  }
}

/** An error of the server's own code (a handler broke a rule of the foundation): 500 for the client, the reason goes to the log. */
export class FoundationError extends Error {
  override readonly name = 'FoundationError';
}

function clip(text: string, max: number): string {
  // Code points, so that a surrogate pair is never split (a lone surrogate is refused by the contract).
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/** A database error by its code only; a constraint name is a name of the schema, not a value. */
function fromDbError(error: DbError): ApiError | null {
  switch (error.code) {
    case 'unique_violation':
      return new ApiError('conflict', 'the object conflicts with an existing one');
    case 'foreign_key_violation':
      return new ApiError('conflict', 'the object refers to something that does not exist or is still referred to');
    case 'check_violation':
    case 'not_null_violation':
    case 'exclusion_violation':
    case 'invalid_value':
      return new ApiError('validation_failed', 'the value is not accepted');
    case 'serialization_failure':
    case 'deadlock':
    case 'optimistic_lock':
      return new ApiError('conflict', 'a concurrent change won, try again');
    case 'timeout':
    case 'cancelled':
    case 'connection':
      return new ApiError('unavailable', 'the service is temporarily unavailable, try again');
    default:
      // Misuse of the client (outside_scope, wrong_role, ...), permission_denied: a defect of the server.
      return null;
  }
}

function fromStatus(status: number): ApiError {
  if (status === 404) return new ApiError('not_found', 'no such endpoint');
  if (status === 405) return new ApiError('not_found', 'no such endpoint', { status: 405 });
  if (status === 413) return new ApiError('payload_too_large', 'the request body is too large');
  if (status === 415) return new ApiError('unsupported', 'unsupported media type');
  if (status === 401) return new ApiError('unauthenticated', 'not signed in');
  if (status === 403) return new ApiError('forbidden', 'not allowed');
  if (status === 429) return new ApiError('rate_limited', 'too many requests');
  if (status >= 400 && status < 500) return new ApiError('validation_failed', 'the request is not valid', { status });
  return new ApiError('internal', 'internal error');
}

/** The 4xx `status`/`statusCode` of a thrown object, or null. */
function clientStatusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const status: unknown = Reflect.get(error, 'status') ?? Reflect.get(error, 'statusCode');
  return typeof status === 'number' && status >= 400 && status <= 499 ? status : null;
}

function fromClientStatus(status: number): ApiError {
  return status === 400 ? new ApiError('validation_failed', 'the request is not valid') : fromStatus(status);
}

/**
 * A client error of Express or Node: http-errors with `expose === true` (made for the client, like the 400 of a broken path). Anything
 * else with a 4xx status may come from an upstream call inside a handler (a 401 of another service is not the caller's sign-in): null,
 * so it is a fault of the server, logged and answered 500.
 */
function clientErrorOf(error: unknown): ApiError | null {
  const status = clientStatusOf(error);
  if (status === null || Reflect.get(error as object, 'expose') !== true) return null;
  return fromClientStatus(status);
}

/**
 * Before routing (Express itself failed, no handler ran yet), any 4xx `status`/`statusCode` is the client's: the error as an ApiError,
 * or null for anything else. Only the error filter calls it, and only for a request without a chosen route.
 */
export function clientErrorBeforeRouting(error: unknown): ApiError | null {
  if (error instanceof ApiError || error instanceof HttpException || error instanceof URIError) return null;
  const status = clientStatusOf(error);
  return status === null ? null : fromClientStatus(status);
}

export interface MappedError {
  readonly status: number;
  readonly body: ErrorResponse;
  readonly headers: Readonly<Record<string, string>>;
  /** True when the server is at fault: the error is logged. */
  readonly logged: boolean;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/** Any thrown value to the answer of the API. Nothing of an unknown error reaches the client. */
export function mapError(error: unknown): MappedError {
  let api: ApiError | null = null;
  if (error instanceof ApiError) api = error;
  else if (error instanceof DbError) api = fromDbError(error);
  else if (error instanceof HttpException) api = fromStatus(error.getStatus());
  // A path parameter with a broken percent-encoding (the router of Express), or another client error of Express: never logged, so the
  // raw path never reaches a log.
  else if (error instanceof URIError) api = new ApiError('validation_failed', 'the path is not valid', { field: 'params' });
  else api = clientErrorOf(error);
  if (api === null || !KNOWN_CODES.has(api.code)) {
    return { status: 500, body: { error: { code: 'internal', message: 'internal error' } }, headers: {}, logged: true };
  }
  const status = Number.isInteger(api.status) && api.status >= 400 && api.status <= 599 ? api.status : 500;
  const message = clip(api.message === '' ? api.code : api.message, MAX_MESSAGE);
  const body: ErrorResponse = {
    error: { code: api.code, message, ...(api.field === undefined ? {} : { field: clip(api.field, MAX_FIELD) }) },
  };
  return { status, body, headers: api.headers, logged: status >= 500 };
}
