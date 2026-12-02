// Query key convention for ALL features, so that a WebSocket event can invalidate "the right queries" without a shared registry:
//
//   ['dozor', orgId, envId | 'all', resource, ...anything]
//
// `resource` is a short name of the data kind. A feature uses `queryKey(scope, 'incidents', 'list', filters)`.
// `resources` produced by events (see invalidation.ts): overview, services, checks, incidents, agents, schedules, oncall.

export interface QueryScope {
  readonly orgId: string;
  /** null: data of the whole company (not tied to one environment). */
  readonly envId: string | null;
}

export const KEY_ROOT = 'dozor';
export const ALL_ENVS = 'all';

export type QueryKey = readonly unknown[];

export function queryKey(scope: QueryScope, resource: string, ...rest: readonly unknown[]): QueryKey {
  return [KEY_ROOT, scope.orgId, scope.envId ?? ALL_ENVS, resource, ...rest];
}

/** Was this key built by queryKey()? A key of any other shape cannot be tied to a company, so cache clearing treats it as belonging to every one. */
export function isScopedKey(key: QueryKey): boolean {
  return key[0] === KEY_ROOT && typeof key[1] === 'string' && key[1] !== '' && typeof key[2] === 'string' && typeof key[3] === 'string';
}

/** Does this key belong to the org, to the env (or to the whole company) and to one of the resources (all when undefined)? */
export function matchesKey(key: QueryKey, orgId: string, envId: string | null, resources: ReadonlySet<string> | 'all'): boolean {
  if (key[0] !== KEY_ROOT || key[1] !== orgId) return false;
  if (envId !== null && key[2] !== envId && key[2] !== ALL_ENVS) return false;
  return resources === 'all' || (typeof key[3] === 'string' && resources.has(key[3]));
}
