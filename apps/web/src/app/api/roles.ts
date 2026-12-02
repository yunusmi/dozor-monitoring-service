import type { RouteAccess } from '../features/contract';
import { ROLES, type Role } from '../session/types';

/** The contracts' levels: a company role, `user` (signed in, no company needed: orgs.create, me.*), or null (no session needed). */
export type EndpointLevel = Role | 'user' | null;

/**
 * A route must not be reachable by someone the API it calls refuses: the route's level has to be at least the endpoint's.
 * Levels, weakest first: no session (`public`, endpoint null) < signed in (`signed-in`, endpoint `user`) < a company role.
 * A role holder is signed in, so a `role` route covers `user`; a `signed-in` route covers `user` but no role.
 * The reverse, a stricter page than the API, is allowed.
 */
export function routeCoversEndpoint(access: RouteAccess, endpoint: EndpointLevel): boolean {
  if (endpoint === null) return true;
  if (access.kind === 'public') return false;
  if (endpoint === 'user') return true;
  if (access.kind !== 'role') return false;
  return ROLES.indexOf(access.minRole) >= ROLES.indexOf(endpoint);
}
