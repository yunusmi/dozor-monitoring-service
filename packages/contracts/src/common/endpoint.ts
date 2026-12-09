// An endpoint descriptor: the single source for the API (validation, guards), the web and mobile clients and OpenAPI.
// The id, method and path keep their literal types, so one import gives a fully typed endpoint.
import type { Action } from '@dozor/core/config';
import { z } from 'zod';
import type { ApiTokenScope, Role } from './primitives.ts';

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

/** `user`: a signed-in person who may have no company yet (create a company, own account); then the four roles. */
export type MinRole = Role | 'user';

export type SuccessStatus = 200 | 201 | 202 | 204;
export type ResponseContentType = 'application/json' | 'text/csv' | 'image/svg+xml' | 'application/zip' | 'application/rss+xml';

/** One possible success response. `schema` is null when there is no content (204). */
export interface ResponseSpec {
  readonly status: SuccessStatus;
  readonly contentType: ResponseContentType;
  readonly schema: z.ZodType | null;
  /** True for a binary body (zip): the schema is a placeholder string marked `format: binary`. */
  readonly binary: boolean;
}

/** Empty parameters and query: an unknown key is an error. */
export const Empty = z.strictObject({});
/** An endpoint without a body accepts none and `{}`, nothing else. */
export const NoBody = Empty.optional();
/** Defaults for an endpoint without params, query or body: `defineEndpoint({ ...NONE, ... })`. */
export const NONE = { params: Empty, query: Empty, body: NoBody } as const;
/** The response schema of a 204. */
export const NoContent = z.undefined();

export interface Endpoint<
  ID extends string = string,
  M extends HttpMethod = HttpMethod,
  Path extends string = string,
  P extends z.ZodType = z.ZodType,
  Q extends z.ZodType = z.ZodType,
  B extends z.ZodType = z.ZodType,
  R extends z.ZodType = z.ZodType,
> {
  /** Stable operation id (`incidents.ack`), also the OpenAPI operationId. */
  readonly id: ID;
  readonly method: M;
  /** Full path with `{param}` placeholders, e.g. `/api/v1/orgs/{org}`. */
  readonly path: Path;
  readonly auth: readonly AuthMethod[];
  /** Path parameters; its keys are exactly the placeholders of `path`. */
  readonly params: P;
  readonly query: Q;
  /** Request body; accepts nothing (or `{}`) when the endpoint has none. */
  readonly body: B;
  /** Body of the primary success response. */
  readonly response: R;
  readonly status: SuccessStatus;
  /** Every success response (the primary one first). */
  readonly responses: readonly ResponseSpec[];
  /** The `Idempotency-Key` header is accepted. */
  readonly idempotent: boolean;
  /** The server stores the response for a replayed key; never for sessions, tokens, backup codes. */
  readonly storeResponse: boolean;
  /** The call writes `audit_log`. */
  readonly audited: boolean;
  /** The lowest role that may call it (owner > admin > engineer > viewer); null when no user role applies (public, agent, token in the path). */
  readonly minRole: MinRole | null;
  /**
   * The action of the rights matrix of @dozor/core/config the endpoint performs. The API derives the role from it and refuses to
   * start when that role is not `minRole`; for a viewing action it also says whether a member limited to some environments may call
   * it. null exactly for an endpoint without a company role (`minRole` null or `user`). Every descriptor of @dozor/contracts has it;
   * it is undefined only for a descriptor made elsewhere (a test) that leaves the action to its route.
   */
  readonly action?: Action | null;
  /** Body fields that need a higher role than the endpoint itself (e.g. the custom domain of a status page: admin). */
  readonly fieldRoles: Readonly<Record<string, MinRole>>;
  readonly deprecated: boolean;
  readonly summary: string;
}

export interface EndpointDef<
  ID extends string,
  M extends HttpMethod,
  Path extends string,
  P extends z.ZodType,
  Q extends z.ZodType,
  B extends z.ZodType,
  R extends z.ZodType,
> {
  readonly id: ID;
  readonly method: M;
  readonly path: Path;
  readonly auth: readonly AuthMethod[];
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  readonly response: R;
  readonly status?: SuccessStatus;
  readonly contentType?: ResponseContentType;
  /** Binary body (zip export). */
  readonly binary?: boolean;
  /** Other success responses of the same endpoint (another status or content type). */
  readonly alsoResponds?: readonly ResponseSpec[];
  readonly idempotent?: boolean;
  readonly storeResponse?: boolean;
  readonly audited?: boolean;
  /** Default: viewer for a user endpoint, null for public, agent, path-token and action-token ones. */
  readonly minRole?: MinRole;
  /**
   * The action of @dozor/core/config whose role is `minRole`. Default: null for an endpoint without a company role (`minRole` null
   * or `user`); an endpoint with a company role names it (a test of the package checks every descriptor).
   */
  readonly action?: Action | null;
  readonly fieldRoles?: Readonly<Record<string, MinRole>>;
  readonly deprecated?: boolean;
  readonly summary: string;
}

export function defineEndpoint<
  const ID extends string,
  const M extends HttpMethod,
  const Path extends string,
  P extends z.ZodType,
  Q extends z.ZodType,
  B extends z.ZodType,
  R extends z.ZodType,
>(def: EndpointDef<ID, M, Path, P, Q, B, R>): Endpoint<ID, M, Path, P, Q, B, R> {
  const status = def.status ?? (def.method === 'POST' ? 201 : 200);
  const idempotent = def.idempotent ?? def.method === 'POST';
  const primary: ResponseSpec = {
    status,
    contentType: def.contentType ?? 'application/json',
    schema: status === 204 ? null : def.response,
    binary: def.binary ?? false,
  };
  const minRole = def.minRole ?? (def.auth.some((a) => a.kind === 'session' || a.kind === 'bearer') ? 'viewer' : null);
  // Without a company role there is no action to name; with one, a missing action stays missing (the API refuses such a route).
  const action = def.action !== undefined ? def.action : minRole === null || minRole === 'user' ? null : undefined;
  return {
    id: def.id,
    method: def.method,
    path: def.path,
    auth: def.auth,
    params: def.params,
    query: def.query,
    body: def.body,
    response: def.response,
    status,
    responses: [primary, ...(def.alsoResponds ?? [])],
    idempotent,
    storeResponse: def.storeResponse ?? idempotent,
    audited: def.audited ?? def.method !== 'GET',
    fieldRoles: def.fieldRoles ?? {},
    minRole,
    ...(action === undefined ? {} : { action }),
    deprecated: def.deprecated ?? false,
    summary: def.summary,
  };
}

/** What a client sends / receives, typed from a descriptor. */
export type ParamsOf<E extends { readonly params: z.ZodType }> = z.input<E['params']>;
export type QueryOf<E extends { readonly query: z.ZodType }> = z.input<E['query']>;
export type BodyOf<E extends { readonly body: z.ZodType }> = z.input<E['body']>;
export type ResponseOf<E extends { readonly response: z.ZodType }> = z.output<E['response']>;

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
