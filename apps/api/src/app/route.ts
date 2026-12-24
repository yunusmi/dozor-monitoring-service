// `@Route(endpoint)`: the only way a handler becomes reachable. The descriptor of @dozor/contracts gives method, path, status, auth,
// schemas, idempotency, audit and the action of core/config, from which the role is derived (T-144).
import { applyDecorators, HttpCode, RequestMapping, RequestMethod, type Type } from '@nestjs/common';
import type { Action } from '@dozor/core/config';
import { ADMIN_PATH_PREFIX, isAdminEndpoint } from '@dozor/contracts/admin';
import type { Endpoint } from '@dozor/contracts/common';
import { checkRouteAccess, RouteDefinitionError } from './access.ts';
import { type BodyPolicy, bodyPolicyOf } from './body-policy.ts';

const ROUTE_KEY = 'dozor:route';
// Nest's own metadata keys (`@nestjs/common` constants, stable since Nest 7).
const PATH_KEY = 'path';
const CONTROLLERS_KEY = 'controllers';

export interface RouteOptions {
  /**
   * Optional, from before T-144: the action of the route is the one of its descriptor (`endpoint.action`). A route that still names
   * one must name exactly that action, otherwise the API does not start. Only a descriptor without an action (made outside
   * @dozor/contracts, a test) takes it from here.
   * The action says which role the route needs (it must equal `minRole` of the descriptor) and whether a member limited to some
   * environments may call it. An object-scoped action (`services.view`, `checks.view`, `incidents.view`) is the explicit mode
   * "viewer access, filtered per object by environment": the limited member gets through, and the handler filters with `viewScope`
   * (lists) and `objectView` (a single object, 404 when not visible). The start refuses it on anything but a viewer-level reading
   * route (see `checkRouteAccess`).
   */
  readonly action?: Action | null;
  /** Open the tenant scope with the acting user as well (`app.user_id`), for handlers that write rows of the account. */
  readonly accountRows?: boolean;
  /**
   * `minRole: 'user'` routes that create a company (orgs.create): the whole request runs in ONE tenant scope of a fresh company id
   * (`ctx.tenant.orgId`, made with uuidv7) with app.user_id set; the key goes to account_idempotency_keys and the audit entry to the
   * audit_log of the new company, all in that one transaction. The handler creates the `orgs` row with exactly that id.
   */
  readonly newOrg?: boolean;
}

export interface RouteDefinition {
  readonly endpoint: Endpoint;
  /** The action of the descriptor (or, for a descriptor without one, the one the route names); null for none. */
  readonly action: Action | null;
  /** The action the route named itself (`RouteOptions.action`); undefined when it did not. Checked against the descriptor at start. */
  readonly routeAction?: Action | null;
  readonly accountRows: boolean;
  readonly newOrg: boolean;
  /** What the route reads of a request body, derived from the descriptor (body-policy.ts). */
  readonly body: BodyPolicy;
  /**
   * Whose route it is, from the descriptor only (T-198): `operator` for a descriptor of @dozor/contracts/admin (the operator API, its
   * own guard and transaction, operator.ts and operator-pipeline.ts), `tenant` for every other one. A route cannot choose it.
   */
  readonly audience: 'tenant' | 'operator';
}

/** Paths of the operator API; no route of a company may live under it (the start refuses it). */
const ADMIN_AREA = '/api/admin/';

const METHODS: Readonly<Record<Endpoint['method'], RequestMethod>> = {
  GET: RequestMethod.GET,
  POST: RequestMethod.POST,
  PUT: RequestMethod.PUT,
  PATCH: RequestMethod.PATCH,
  DELETE: RequestMethod.DELETE,
};

/** `/api/v1/services/{id}` to the Express form `/api/v1/services/:id`. */
export function expressPath(path: string): string {
  return path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1');
}

/** The route of a descriptor: its action comes from the descriptor; one the route names is kept for the start-up check. */
export function routeDefinition(endpoint: Endpoint, options: RouteOptions = {}): RouteDefinition {
  const action = endpoint.action !== undefined ? endpoint.action : (options.action ?? null);
  return {
    endpoint,
    action,
    ...(options.action === undefined ? {} : { routeAction: options.action }),
    accountRows: options.accountRows ?? false,
    newOrg: options.newOrg ?? false,
    body: bodyPolicyOf(endpoint),
    audience: isAdminEndpoint(endpoint) ? 'operator' : 'tenant',
  };
}

/**
 * The start-up rules of the two request targets. An operator route: under ADMIN_PATH_PREFIX, no way of a company in `auth`, no role and
 * no action, audited (every operator call writes operator_audit_log), no Idempotency-Key, no route options. A route of a company: never
 * under /api/admin/.
 */
export function checkAudience(route: RouteDefinition): void {
  const { endpoint } = route;
  const where = `endpoint ${endpoint.id}`;
  if (route.audience === 'tenant') {
    if (endpoint.path.startsWith(ADMIN_AREA)) throw new RouteDefinitionError(`${where}: a route of a company under ${ADMIN_AREA}`);
    return;
  }
  if (!endpoint.path.startsWith(ADMIN_PATH_PREFIX)) throw new RouteDefinitionError(`${where}: an operator route outside ${ADMIN_PATH_PREFIX}`);
  if (endpoint.auth.length > 0) throw new RouteDefinitionError(`${where}: an operator route accepts no way of a company`);
  if (endpoint.minRole !== null || route.action !== null) throw new RouteDefinitionError(`${where}: an operator route has no role and no action`);
  if (!endpoint.audited) throw new RouteDefinitionError(`${where}: every operator route is audited`);
  if (endpoint.idempotent) throw new RouteDefinitionError(`${where}: an operator route takes no Idempotency-Key`);
  if (route.accountRows || route.newOrg || route.routeAction !== undefined) throw new RouteDefinitionError(`${where}: an operator route takes no route options`);
}

export function Route(endpoint: Endpoint, options: RouteOptions = {}): MethodDecorator {
  const definition = routeDefinition(endpoint, options);
  const remember: MethodDecorator = (_target, _key, descriptor) => {
    Reflect.defineMetadata(ROUTE_KEY, definition, descriptor.value as object);
  };
  return applyDecorators(
    RequestMapping({ path: expressPath(endpoint.path), method: METHODS[endpoint.method] }),
    HttpCode(endpoint.status),
    remember,
  );
}

/** The route of a handler function, or undefined for one that was not declared with @Route. */
export function routeOf(handler: unknown): RouteDefinition | undefined {
  if (typeof handler !== 'function') return undefined;
  const value: unknown = Reflect.getMetadata(ROUTE_KEY, handler);
  return value === undefined ? undefined : (value as RouteDefinition);
}

/** Every handler of the controllers of a Nest module. A request mapping without @Route, or a controller prefix, fails the start. */
export function routesOfModule(moduleClass: Type<unknown>): RouteDefinition[] {
  const controllers: unknown = Reflect.getMetadata(CONTROLLERS_KEY, moduleClass);
  const routes: RouteDefinition[] = [];
  for (const controller of Array.isArray(controllers) ? (controllers as Type<unknown>[]) : []) {
    const prefix: unknown = Reflect.getMetadata(PATH_KEY, controller);
    if (prefix !== undefined && prefix !== '/' && prefix !== '') {
      throw new RouteDefinitionError(`${controller.name}: a controller has no path prefix, the descriptor has the full path`);
    }
    // Nest maps inherited handlers too, so the whole prototype chain is checked (the nearest definition of a name wins, as in JS).
    // Property descriptors only: a getter is never called at start (it would run code of the module with the prototype as `this`).
    const nearest = new Map<string, PropertyDescriptor>();
    for (let proto: object | null = controller.prototype as object; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, name);
        if (name !== 'constructor' && !nearest.has(name) && descriptor !== undefined) nearest.set(name, descriptor);
      }
    }
    for (const [name, descriptor] of nearest) {
      // An accessor is no handler (Nest maps methods only); its getter is not run.
      const handler: unknown = 'value' in descriptor ? descriptor.value : undefined;
      if (typeof handler !== 'function') continue;
      const route = routeOf(handler);
      if (route !== undefined) routes.push(route);
      else if (Reflect.getMetadata(PATH_KEY, handler) !== undefined) {
        throw new RouteDefinitionError(`${controller.name}.${name}: a route is declared with @Route(endpoint) only`);
      }
    }
  }
  return routes;
}

/**
 * Start-up check of all routes together: each one well formed, no endpoint twice. A route that names an action other than the one of
 * its descriptor fails here, so the descriptor stays the single source (a module written before T-144 may still name the same one).
 */
export function checkRoutes(routes: readonly RouteDefinition[]): void {
  const seen = new Set<string>();
  for (const route of routes) {
    const declared = route.endpoint.action;
    if (route.routeAction !== undefined && declared !== undefined && route.routeAction !== declared) {
      throw new RouteDefinitionError(
        `endpoint ${route.endpoint.id}: the route names the action ${String(route.routeAction)}, the descriptor ${String(declared)}`,
      );
    }
    checkRouteAccess(route.endpoint, route.action);
    checkAudience(route);
    if (route.newOrg && route.endpoint.minRole !== 'user') throw new RouteDefinitionError(`endpoint ${route.endpoint.id}: newOrg is for minRole user`);
    const key = `${route.endpoint.method} ${route.endpoint.path}`;
    if (seen.has(route.endpoint.id) || seen.has(key)) throw new RouteDefinitionError(`endpoint ${route.endpoint.id} is bound twice`);
    seen.add(route.endpoint.id);
    seen.add(key);
  }
}
