import { z } from 'zod';
import { text } from './primitives.ts';

/** Machine-readable error codes. Clients switch on `code`, never on `message`. */
export const ERROR_CODES = [
  'validation_failed',
  'unauthenticated',
  'forbidden',
  'insufficient_scope',
  'env_scope_denied',
  'not_found',
  'conflict',
  'idempotency_conflict',
  'idempotency_in_progress',
  'rate_limited',
  'payload_too_large',
  'mfa_required',
  'invalid_code',
  'code_expired',
  'account_locked',
  'email_not_verified',
  'email_taken',
  'password_weak',
  'password_leaked',
  'invalid_credentials',
  'token_invalid',
  'token_expired',
  'slug_taken',
  'slug_reserved',
  'domain_not_verified',
  'limit_reached',
  'target_blocked',
  'dependency_cycle',
  'invalid_state',
  'region_mismatch',
  /** AI is off: turned off for the company (orgs.ai_enabled) or not set up for its region (T-082, Q-13). Not a transient failure. */
  'ai_unavailable',
  'unsupported',
  'unavailable',
  'internal',
] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

const errorBody = {
  message: text(1000),
  /** Name of the request field the error is about (dotted path), if any. */
  field: text(200).optional(),
} as const;

/** What the server emits: `{error:{code,message,field?}}` with a code of the closed list. */
export const ErrorResponse = z.object({ error: z.object({ code: ErrorCode, ...errorBody }) });
export type ErrorResponse = z.infer<typeof ErrorResponse>;

/**
 * What a released client should parse: the list grows with the server, so an unknown code must not fail the parse
 * of the whole error (mobile apps in the field are older than the server).
 */
export const ErrorResponseTolerant = z.object({
  error: z.object({ code: z.union([ErrorCode, text(64, 1)]), ...errorBody }),
});
