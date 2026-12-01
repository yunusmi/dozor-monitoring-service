// An endpoint descriptor: the single source for the API (validation, guards), the web and mobile clients and OpenAPI.
import { z } from 'zod';
import type { ApiTokenScope } from './primitives.ts';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** One accepted way to authenticate. An endpoint lists every kind it accepts (any one is enough). */
export type AuthMethod =
  | { readonly kind: 'public' }
  /** Cookie session of the web app. */
  | { readonly kind: 'session' }
  /** Mobile access token (`Authorization: Bearer`). */
  | { readonly kind: 'bearer' }
  /** API token (CI, Terraform); the token must carry at least one of the scopes. */
  | { readonly kind: 'api_token'; readonly scopes: readonly ApiTokenScope[] }
  /** `Authorization: Bearer dz_agent_...` of the agent gateway. */
  | { readonly kind: 'agent' }
  /** The secret token is part of the path (heartbeat). */
  | { readonly kind: 'path_token' }
  /** One-time token from a push or Telegram action payload. */
  | { readonly kind: 'action_token' };

export const PUBLIC: readonly AuthMethod[] = [{ kind: 'public' }];
export const USER: readonly AuthMethod[] = [{ kind: 'session' }, { kind: 'bearer' }];
export const AGENT: readonly AuthMethod[] = [{ kind: 'agent' }];
export const PATH_TOKEN: readonly AuthMethod[] = [{ kind: 'path_token' }];
export const ACTION_TOKEN: readonly AuthMethod[] = [{ kind: 'action_token' }];
/** A signed-in user, or an API token that carries one of `scopes`. */
export function userOrToken(...scopes: readonly ApiTokenScope[]): readonly AuthMethod[] {
  return [...USER, { kind: 'api_token', scopes }];
}

export type SuccessStatus = 200 | 201 | 202 | 204;
export type ResponseContentType = 'application/json' | 'text/csv' | 'image/svg+xml' | 'application/zip';

export const Empty = z.strictObject({});
export const NoBody = z.undefined();
/** Defaults for an endpoint without params, query or body: `defineEndpoint({ ...NONE, ... })`. */
export const NONE = { params: Empty, query: Empty, body: NoBody } as const;

export interface Endpoint<
  P extends z.ZodType = z.ZodType,
  Q extends z.ZodType = z.ZodType,
  B extends z.ZodType = z.ZodType,
  R extends z.ZodType = z.ZodType,
> {
  /** Stable operation id (`incidents.ack`), also the OpenAPI operationId. */
  readonly id: string;
  readonly method: HttpMethod;
  /** Full path with `{param}` placeholders, e.g. `/api/v1/orgs/{org}`. */
  readonly path: string;
  readonly auth: readonly AuthMethod[];
  /** Path parameters; its keys are exactly the placeholders of `path`. */
  readonly params: P;
  readonly query: Q;
  /** Request body; `z.undefined()` when there is none. */
  readonly body: B;
  /** Body of the success response (`z.undefined()` for 204). */
  readonly response: R;
  readonly status: SuccessStatus;
  readonly contentType: ResponseContentType;
  /** True for POST: the `Idempotency-Key` header is accepted. */
  readonly idempotent: boolean;
  /** Mutating requests write `audit_log`. */
  readonly audited: boolean;
  readonly deprecated: boolean;
  readonly summary: string;
}

export interface EndpointDef<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType> {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly auth: readonly AuthMethod[];
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  readonly response: R;
  readonly status?: SuccessStatus;
  readonly contentType?: ResponseContentType;
  readonly deprecated?: boolean;
  readonly summary: string;
}

export function defineEndpoint<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType>(
  def: EndpointDef<P, Q, B, R>,
): Endpoint<P, Q, B, R> {
  return {
    id: def.id,
    method: def.method,
    path: def.path,
    auth: def.auth,
    params: def.params,
    query: def.query,
    body: def.body,
    response: def.response,
    status: def.status ?? (def.method === 'POST' ? 201 : 200),
    contentType: def.contentType ?? 'application/json',
    idempotent: def.method === 'POST',
    audited: def.method !== 'GET',
    deprecated: def.deprecated ?? false,
    summary: def.summary,
  };
}

/** Names of the `{placeholders}` of a path template, in order. */
export function pathParamNames(path: string): string[] {
  return [...path.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1] ?? '');
}

/** Fills a path template; every value is percent-encoded. A missing parameter throws. */
export function buildPath(path: string, params: Readonly<Record<string, string>>): string {
  return path.replace(/\{([A-Za-z0-9_]+)\}/g, (_all, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (value === undefined) throw new RangeError(`missing path parameter ${name}`);
    return encodeURIComponent(value);
  });
}
