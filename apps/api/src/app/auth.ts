// Who calls. A descriptor lists the accepted ways (`auth`); an Authenticator of a module (T-030 sessions and bearer tokens, T-031 API
// tokens, the agent gateway, heartbeat, action tokens) recognises one way each. The guard asks them in the order of the descriptor:
// the first that recognises the request decides. Nothing recognised: `public` lets an anonymous caller in, otherwise 401.
// A way without an authenticator recognises nothing, so until a module brings it every such endpoint answers 401 (fail closed).
// The operator (T-198, operator.ts) is no way of this list: a route of the operator API (`route.audience === 'operator'`) is answered
// by the operator credential alone, and every other route answers a request that carries one `not_found` before any way is asked.
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { ApiTokenScope, AUDIT_SOURCES, AuthMethod, Endpoint } from '@dozor/contracts/common';
import type { TenantScope } from '@dozor/database/client';
import type { RowLock } from '@dozor/database/models/core';
import { ApiError, FoundationError } from './errors.ts';
import { authenticateOperator, carriesOperatorCredential, type OperatorApiDatabase, operatorNotFound, operatorPeerAllowed, type OperatorPrincipal } from './operator.ts';
import type { RateLimiter } from './rate-limit.ts';
import { stateOf } from './request-state.ts';
import { routeOf } from './route.ts';
import { type ApiModels, AUTHENTICATORS, CLOCK, type Clock, LIMITERS, OPERATOR_DATABASE } from './tokens.ts';

/** The audit sources an action token can carry: the channel whose message held it (T-152). */
export const ACTION_TOKEN_SOURCES = ['push', 'telegram'] as const satisfies readonly (typeof AUDIT_SOURCES)[number][];
export type ActionTokenSource = (typeof ACTION_TOKEN_SOURCES)[number];

export type Principal =
  | { readonly kind: 'anonymous' }
  /** A person: cookie session (web) or bearer access token (mobile). `source` goes into the audit log. */
  | {
      readonly kind: 'user';
      readonly userId: string;
      readonly via: 'session' | 'bearer';
      readonly sessionId: string | null;
      readonly source: (typeof AUDIT_SOURCES)[number];
      /**
       * T-382: whether the person had a second factor (TOTP) switched on, read with the session in the authenticator's own account
       * scope, so a company that requires one is checked without a second connection. Missing: none (fail closed).
       */
      readonly secondFactor?: boolean;
    }
  /** An API token of a company with its effective scopes and environments (already narrowed to the rights of its creator). */
  | {
      readonly kind: 'token';
      readonly tokenId: string;
      readonly orgId: string;
      readonly scopes: readonly ApiTokenScope[];
      readonly envScope: readonly string[] | null;
    }
  | { readonly kind: 'agent'; readonly agentId: string; readonly orgId: string }
  /** A secret in the path (heartbeat): the object it names. */
  | { readonly kind: 'path_token'; readonly orgId: string; readonly objectId: string }
  /**
   * A one-time token of a push or Telegram action: acts as this person in this company, on this incident only (T-239). `incidentId`
   * (lower case) is the incident the token was made for: a route of another incident answers 404. `tokenId` is the id of its row
   * (never the secret): the route uses the token up in the transaction of the request, so a refused action leaves it unused.
   */
  | {
      readonly kind: 'action_token';
      readonly orgId: string;
      readonly userId: string;
      readonly incidentId: string;
      readonly tokenId: string;
      /** Where the token was pressed (Q-62 answer 5, T-152): the audit entry of the action carries it. */
      readonly source: ActionTokenSource;
    };

/**
 * Whoever the guard let in: a principal of the company routes, or the operator (T-198), who is kept out of `Principal` on purpose so
 * that no handler or module of a company ever has to consider one (it only reaches the operator routes, `OperatorContext`).
 */
export type Caller = Principal | OperatorPrincipal;

type AuthKind = Exclude<AuthMethod['kind'], 'public'>;

/** What an authenticator may read: headers and cookies, the raw path parameters. Never the body. */
export interface AuthRequest {
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
  readonly params: Readonly<Record<string, string>>;
  cookie(name: string): string | undefined;
}

export interface Authenticator {
  readonly kind: AuthKind;
  /**
   * Null: the request does not carry this kind of credential. A credential that is there but wrong throws an ApiError
   * (`unauthenticated`, `token_expired`, ...); it never falls through to the next way.
   */
  authenticate(request: AuthRequest, method: AuthMethod): Promise<Principal | null>;
  /**
   * Optional, for the `api_token` way: the token of `principal` read again in the transaction of the request (`tenant`), with `lock`
   * on its rows (`share` for a change, `none` for reading), so that a creator demoted or a token narrowed between the authentication
   * and the request is seen (T-151). Resolves to the token principal with its CURRENT scopes and environments (already narrowed to
   * the rights of its creator); a token revoked or expired meanwhile throws an ApiError (`token_invalid`, ...). The pipeline calls it
   * for every token request of a company, repeats the scope and environment checks on the result and hands it to the handler as
   * `ctx.principal`.
   */
  reread?(tenant: TenantScope<ApiModels>, principal: Principal, lock: RowLock): Promise<Principal>;
}

/** Which principal each way must produce. */
const PRINCIPAL_OF: Readonly<Record<AuthKind, Principal['kind']>> = {
  session: 'user',
  bearer: 'user',
  api_token: 'token',
  agent: 'agent',
  path_token: 'path_token',
  action_token: 'action_token',
};

export interface RequestLimiters {
  readonly address: RateLimiter;
  readonly caller: RateLimiter;
}

/** Cookie header to one value, without a dependency. The first occurrence wins; a value is not decoded. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header.length > 8192) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function authRequestOf(request: IncomingMessage & { params?: Record<string, string> }): AuthRequest {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.params ?? {})) if (typeof value === 'string') params[key] = value;
  return {
    method: request.method ?? 'GET',
    headers: request.headers,
    params,
    cookie: (name) => readCookie(request.headers.cookie, name),
  };
}

/** The key of a caller for the rate limit; null for an anonymous one (the address limit covers it). */
export function callerKey(principal: Caller): string | null {
  switch (principal.kind) {
    case 'user':
      return `user:${principal.userId}`;
    case 'token':
      return `token:${principal.tokenId}`;
    case 'agent':
      return `agent:${principal.agentId}`;
    case 'path_token':
      return `path:${principal.objectId}`;
    case 'action_token':
      return `action:${principal.userId}`;
    case 'operator':
      return `operator:${principal.operatorId}`;
    default:
      return null;
  }
}

/** The scope check of a token against the `api_token` ways of the descriptor: one of its scopes must be one the endpoint accepts. */
export function checkTokenScope(endpoint: Endpoint, principal: Principal): void {
  if (principal.kind !== 'token') throw new FoundationError('not an API token');
  const scopes: readonly string[] = principal.scopes;
  const accepted = endpoint.auth.some((method) => method.kind === 'api_token' && method.scopes.some((scope) => scopes.includes(scope)));
  if (!accepted) throw new ApiError('insufficient_scope', 'the token has no scope for this call');
}

/** Builds the list of authenticators: one per kind, a second one for the same kind fails the start. */
export function indexAuthenticators(authenticators: readonly Authenticator[]): ReadonlyMap<AuthKind, Authenticator> {
  const byKind = new Map<AuthKind, Authenticator>();
  for (const authenticator of authenticators) {
    if (!Object.hasOwn(PRINCIPAL_OF, authenticator.kind)) throw new FoundationError(`unknown authenticator kind ${String(authenticator.kind)}`);
    if (byKind.has(authenticator.kind)) throw new FoundationError(`two authenticators for ${authenticator.kind}`);
    byKind.set(authenticator.kind, authenticator);
  }
  return byKind;
}

@Injectable()
export class AuthGuard implements CanActivate {
  readonly #byKind: ReadonlyMap<AuthKind, Authenticator>;

  constructor(
    @Inject(AUTHENTICATORS) authenticators: readonly Authenticator[],
    @Inject(LIMITERS) private readonly limiters: RequestLimiters,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(OPERATOR_DATABASE) private readonly operators: OperatorApiDatabase | null,
  ) {
    this.#byKind = indexAuthenticators(authenticators);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<IncomingMessage & { params?: Record<string, string> }>();
    const route = routeOf(context.getHandler());
    // Every handler is declared with @Route (checked at start); anything else is never reachable.
    if (route === undefined) throw new FoundationError('a handler without @Route');
    const state = stateOf(request);
    state.route = route;
    let principal: Caller;
    if (route.audience === 'operator') {
      // The operator API: the operator credential alone; a person, a token or nobody is answered as if the route did not exist.
      if (!operatorPeerAllowed(request.socket.remoteAddress, process.env)) throw operatorNotFound();
      principal = await authenticateOperator(this.operators, request.headers);
    } else {
      // A route of a company never sees an operator credential: not offered to any way, answered as if the route did not exist.
      if (carriesOperatorCredential(request.headers)) throw operatorNotFound();
      principal = await this.#authenticate(route.endpoint.auth, authRequestOf(request));
    }
    state.principal = principal;
    const key = callerKey(principal);
    if (key !== null) this.limiters.caller.check(key, this.clock().getTime());
    return true;
  }

  async #authenticate(methods: readonly AuthMethod[], request: AuthRequest): Promise<Principal> {
    let isPublic = false;
    for (const method of methods) {
      if (method.kind === 'public') {
        isPublic = true;
        continue;
      }
      const authenticator = this.#byKind.get(method.kind);
      if (authenticator === undefined) continue;
      const principal = await authenticator.authenticate(request, method);
      if (principal === null) continue;
      if (principal.kind !== PRINCIPAL_OF[method.kind]) throw new FoundationError(`authenticator ${method.kind} gave a ${principal.kind}`);
      // The source goes into the audit entry: an action token without a known one is a defect of its authenticator, never `api`.
      if (principal.kind === 'action_token' && !(ACTION_TOKEN_SOURCES as readonly unknown[]).includes(principal.source)) {
        throw new FoundationError('authenticator action_token gave no source');
      }
      if (method.kind === 'api_token' && principal.kind === 'token' && !principal.scopes.some((scope) => method.scopes.includes(scope))) {
        throw new ApiError('insufficient_scope', 'the token has no scope for this call');
      }
      return principal;
    }
    if (isPublic) return { kind: 'anonymous' };
    throw new ApiError('unauthenticated', 'not signed in');
  }
}
