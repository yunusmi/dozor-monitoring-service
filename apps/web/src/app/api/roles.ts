import type { RouteAccess } from '../features/contract';
import { ROLES, type Role } from '../session/types';

/**
 * A route must not be reachable by a role that the API it calls refuses: the route's minRole has to be at least the endpoint's.
 * (The reverse, a stricter page than the API, is allowed.) `null` for the endpoint = no role needed. Public and signed-in routes have
 * no role, so they only fit endpoints that need none.
 */
export function routeCoversEndpoint(access: RouteAccess, endpointMinRole: Role | null): boolean {
  if (endpointMinRole === null) return true;
  if (access.kind !== 'role') return false;
  return ROLES.indexOf(access.minRole) >= ROLES.indexOf(endpointMinRole);
}
