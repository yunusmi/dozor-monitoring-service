import type { RouteAccess } from '../features/contract';
import type { SessionState } from './store';
import { hasRole, type Role } from './types';

/** May the current session open something with this access? Deny by default: anything not clearly allowed is a no. */
export function canAccess(access: RouteAccess, state: SessionState): boolean {
  if (access.kind === 'public') return true;
  if (state.status !== 'authenticated') return false;
  if (access.kind === 'signed-in') return true;
  return hasRole(state.company?.role, access.minRole);
}

export function canWithRole(minRole: Role | undefined, state: SessionState): boolean {
  if (state.status !== 'authenticated') return false;
  return minRole === undefined ? true : hasRole(state.company?.role, minRole);
}
