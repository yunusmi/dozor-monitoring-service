// Answers and audit snapshots of environments and services. A service shows the addresses of the environments in view only (Q-51);
// its dependencies are never filtered by the scope of the reader (Q-58, T-076): a client that replaces the list with PUT must not
// drop edges it was not shown.
import type { StoredDep, StoredEnv, StoredEnvironment, StoredService } from './store.ts';

export function environmentView(env: StoredEnvironment) {
  return { id: env.id, name: env.name, key: env.key, oncall_enabled: env.oncallEnabled, copied_from: env.copiedFrom, created_at: env.createdAt.toISOString() };
}

export function environmentAudit(env: StoredEnvironment): Record<string, unknown> {
  return { id: env.id, name: env.name, key: env.key, oncall_enabled: env.oncallEnabled, copied_from: env.copiedFrom };
}

export const serviceEnvView = (env: StoredEnv) => ({ env_id: env.envId, base_url: env.baseUrl, enabled: env.enabled });

/** A manual edge is confirmed when it is made; one found by traffic when a person confirmed it (Q-39). */
export const depView = (dep: StoredDep) => ({ depends_on_id: dep.dependsOnId, source: dep.source, confirmed: dep.source === 'manual' || dep.confirmedAt !== null });

/** `envIds`: the environments in view (objectView); null for a caller of every environment. */
export function serviceView(service: StoredService, envIds: readonly string[] | null) {
  const shown = envIds === null ? service.envs : service.envs.filter((env) => envIds.includes(env.envId));
  return {
    id: service.id,
    name: service.name,
    type: service.type,
    owner_team: service.ownerTeam,
    managed_by: service.managedBy,
    envs: shown.map(serviceEnvView),
    deps: service.deps.map(depView),
    created_at: service.createdAt.toISOString(),
  };
}

export function serviceAudit(service: StoredService): Record<string, unknown> {
  return {
    id: service.id,
    name: service.name,
    type: service.type,
    owner_team: service.ownerTeam,
    managed_by: service.managedBy,
    envs: service.envs.map((env) => ({ env_id: env.envId, base_url: env.baseUrl, enabled: env.enabled })),
    deps: service.deps.map(depView),
  };
}
