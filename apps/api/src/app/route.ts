// `@Route(endpoint, { action })`: the only way a handler becomes reachable. The descriptor of @dozor/contracts gives method, path,
// status, auth, schemas, idempotency and audit; the route adds the action of core/config, from which the role is derived.
import { applyDecorators, HttpCode, RequestMapping, RequestMethod, type Type } from '@nestjs/common';
import type { Action } from '@dozor/core/config';
import type { Endpoint } from '@dozor/contracts/common';
import { checkRouteAccess, RouteDefinitionError } from './access.ts';

const ROUTE_KEY = 'dozor:route';
// Nest's own metadata keys (`@nestjs/common` constants, stable since Nest 7).
const PATH_KEY = 'path';
const CONTROLLERS_KEY = 'controllers';

export interface RouteOptions {
  /**
   * The action of core/config the route performs; its role must equal `minRole` of the descriptor. `null` exactly for descriptors
   * without a company role (public, agent, token in the path, `minRole: 'user'`).
   * The action also says whether a member limited to some environments may call the route. An object-scoped action
   * (`services.view`, `checks.view`, `incidents.view`) is the explicit mode "viewer access, filtered per object by environment": the
   * limited member gets through, and the handler filters with `viewScope` (lists) and `objectView` (a single object, 404 when not
   * visible). The start refuses it on anything but a viewer-level reading route (see `checkRouteAccess`).
   */
  readonly action: Action | null;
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
  readonly action: Action | null;
  readonly accountRows: boolean;
  readonly newOrg: boolean;
}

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

export function Route(endpoint: Endpoint, options: RouteOptions): MethodDecorator {
  const definition: RouteDefinition = { endpoint, action: options.action, accountRows: options.accountRows ?? false, newOrg: options.newOrg ?? false };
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
    const names = new Set<string>();
    for (let proto: object | null = controller.prototype as object; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
      for (const name of Object.getOwnPropertyNames(proto)) if (name !== 'constructor') names.add(name);
    }
    const instance = controller.prototype as Record<string, unknown>;
    for (const name of names) {
      const handler: unknown = instance[name];
      if (typeof handler !== 'function') continue;
      const route = routeOf(handler);
      if (route !== undefined) routes.push(route);
      else if (Reflect.getMetadata(PATH_KEY, handler) !== undefined) {
        throw new RouteDefinitionError(`${controller.name}.${name}: a route is declared with @Route(endpoint, { action }) only`);
      }
    }
  }
  return routes;
}

/** Start-up check of all routes together: each one well formed, no endpoint twice. */
export function checkRoutes(routes: readonly RouteDefinition[]): void {
  const seen = new Set<string>();
  for (const route of routes) {
    checkRouteAccess(route.endpoint, route.action);
    if (route.newOrg && route.endpoint.minRole !== 'user') throw new RouteDefinitionError(`endpoint ${route.endpoint.id}: newOrg is for minRole user`);
    const key = `${route.endpoint.method} ${route.endpoint.path}`;
    if (seen.has(route.endpoint.id) || seen.has(key)) throw new RouteDefinitionError(`endpoint ${route.endpoint.id} is bound twice`);
    seen.add(route.endpoint.id);
    seen.add(key);
  }
}
