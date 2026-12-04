// Pure parts of the API tokens (T2): which kind of token a set of scopes gets, how a stored row is shown, how the refusals of core
// become API errors, and how a bearer value is recognised. No database, no Nest: unit tests cover all of it.
import type { TokenGrantError } from '@dozor/core/config';
import { API_TOKEN_SCOPES } from '@dozor/contracts/common';
import { TOKEN_PREFIXES, type TokenKind } from '@dozor/crypto/tokens';
import { ApiError } from '../../app/index.ts';

/** The kinds of @dozor/crypto that are API tokens of a company (the mockups: CI, Terraform, read-only). */
export const API_TOKEN_KINDS = ['ci', 'terraform', 'read'] as const satisfies readonly TokenKind[];
export type ApiTokenKind = (typeof API_TOKEN_KINDS)[number];

const READ_SCOPES: ReadonlySet<string> = new Set(['incidents:read', 'metrics:read']);
const CONFIG_SCOPES: ReadonlySet<string> = new Set(['services:write', 'checks:write']);

/**
 * The prefix only helps a person recognise a token (`dz_rd_` cannot write); the rights are the scopes, never the prefix.
 * ASSUMED (the contract has no kind): only read scopes give `read`, a scope that changes services or checks gives `terraform`,
 * anything else (deploys, incidents, heartbeat) `ci`.
 */
export function tokenKindFor(scopes: readonly string[]): ApiTokenKind {
  if (scopes.length > 0 && scopes.every((scope) => READ_SCOPES.has(scope))) return 'read';
  if (scopes.some((scope) => CONFIG_SCOPES.has(scope))) return 'terraform';
  return 'ci';
}

const API_PREFIXES: readonly string[] = API_TOKEN_KINDS.map((kind) => TOKEN_PREFIXES[kind]);
// `Bearer <value>`: one space or more, the value without white space. Longer headers are not ours (a token has at most 64 characters).
const BEARER = /^Bearer +(\S{1,200})$/i;

/**
 * The API token a request carries, or null when it carries none: no Authorization header, another scheme, or a bearer value that
 * is not of an API token kind (a mobile access token `dz_at_` belongs to the bearer authenticator). A value with an API token prefix
 * is returned as it is, also when it is malformed: it is ours, and a wrong one must be refused, never passed on.
 */
export function apiTokenOf(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string' || header.length > 256) return null;
  const match = BEARER.exec(header.trim());
  const value = match?.[1];
  if (value === undefined) return null;
  return API_PREFIXES.some((prefix) => value.startsWith(prefix)) ? value : null;
}

/** The first refusal of `validateTokenGrant` as an API error with the field it is about. */
export function grantError(errors: readonly TokenGrantError[]): ApiError | null {
  const [first] = errors;
  if (first === undefined) return null;
  switch (first.code) {
    case 'not_allowed':
      return new ApiError('forbidden', 'your role does not allow creating tokens');
    case 'no_scopes':
      return new ApiError('validation_failed', 'a token needs at least one scope', { field: 'body.scopes' });
    case 'unknown_scope':
      return new ApiError('validation_failed', 'unknown scope', { field: 'body.scopes' });
    case 'env_scope_invalid':
      return new ApiError('validation_failed', 'the environment list is not valid', { field: 'body.env_scope' });
    case 'env_scope_empty':
      return new ApiError('validation_failed', 'a limited token needs at least one environment', { field: 'body.env_scope' });
    case 'env_scope_unknown':
      return new ApiError('validation_failed', 'an environment of the list does not exist in this company', { field: 'body.env_scope' });
    case 'expiry_invalid':
      return new ApiError('validation_failed', 'the expiry is not a valid time', { field: 'body.expires_at' });
    case 'expiry_in_past':
      return new ApiError('validation_failed', 'the expiry must be in the future', { field: 'body.expires_at' });
    case 'now_invalid':
    default:
      return new ApiError('internal', 'the token could not be checked');
  }
}

/** The stored row as the list shows it (the contract `ApiToken`): never the hash, the mask stands in for the value. */
export interface StoredToken {
  readonly id: string;
  readonly name: string;
  readonly mask: string;
  readonly scopes: readonly string[];
  readonly envScope: readonly string[] | null;
  readonly createdBy: string | null;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
}

export interface TokenView {
  readonly id: string;
  readonly name: string;
  readonly scopes: string[];
  readonly env_scope: string[] | null;
  readonly expires_at: string | null;
  readonly last_used_at: string | null;
  readonly created_by: string | null;
  readonly prefix: string;
}

export function tokenView(token: StoredToken): TokenView {
  return {
    id: token.id,
    name: token.name,
    scopes: [...token.scopes],
    env_scope: token.envScope === null ? null : [...token.envScope],
    expires_at: token.expiresAt?.toISOString() ?? null,
    last_used_at: token.lastUsedAt?.toISOString() ?? null,
    created_by: token.createdBy,
    prefix: token.mask,
  };
}

/** What the audit log keeps of a token: what it may do, never the value, the hash or the mask. */
export function tokenAudit(token: StoredToken): Record<string, unknown> {
  return {
    id: token.id,
    name: token.name,
    scopes: [...token.scopes],
    env_scope: token.envScope === null ? 'all' : [...token.envScope],
    expires_at: token.expiresAt?.toISOString() ?? null,
    created_by: token.createdBy,
  };
}

/** Scopes once each, in the order of the contract list (API_TOKEN_SCOPES); the CHECK of the table wants each scope at most once. */
export function normaliseScopes<S extends string>(scopes: readonly S[]): S[] {
  const rank = (scope: string): number => {
    const at = (API_TOKEN_SCOPES as readonly string[]).indexOf(scope);
    return at === -1 ? API_TOKEN_SCOPES.length : at;
  };
  return [...new Set(scopes)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Environment ids once each, lower case (a uuid in another case is the same environment). */
export function normaliseEnvScope(envScope: readonly string[] | null): string[] | null {
  return envScope === null ? null : [...new Set(envScope.map((id) => id.toLowerCase()))];
}

/** `last_used_at` is written at most once per this interval: a busy CI token must not write on every call. */
export const LAST_USED_INTERVAL_MS = 60_000;

export function shouldTouch(lastUsedAt: Date | null, now: Date): boolean {
  return lastUsedAt === null || now.getTime() - lastUsedAt.getTime() >= LAST_USED_INTERVAL_MS || now.getTime() < lastUsedAt.getTime();
}
