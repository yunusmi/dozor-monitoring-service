// Q-62 (answered): a check left without environments or without its agent stays, shown as not running with the reason, never deleted.
// A check runs nowhere when
//  - `no_environments`: none of its environments is an enabled, live (not archived) environment of its service (its own list, or
//    those of the service when it has none);
//  - `agent_removed` / `agent_offline`: it runs on agents only and none of them can run it: no listed agent exists any more
//    (`agent_removed`), or the ones that exist are offline (`agent_offline`). A check with a cloud location always runs.
// A heartbeat has no locations: only its environments count.
import type { StoredService } from '../services/store.ts';
import type { NOT_RUNNING_REASONS } from './descriptors.ts';
import type { StoredAgent, StoredCheck } from './store.ts';
import { agentIdsOf } from './validate.ts';

export type NotRunningReason = (typeof NOT_RUNNING_REASONS)[number];

/** The environments a check runs in now: its own list (or the service's), enabled rows of its service, live environments. */
export function runEnvIdsOf(check: Pick<StoredCheck, 'envIds'>, service: StoredService, companyEnvIds: readonly string[]): string[] {
  const live = new Set(companyEnvIds);
  const enabled = service.envs.filter((env) => env.enabled && live.has(env.envId)).map((env) => env.envId);
  return check.envIds === null ? enabled : enabled.filter((id) => check.envIds?.includes(id) === true);
}

export function notRunningReason(
  check: Pick<StoredCheck, 'kind' | 'envIds' | 'runFrom'>,
  service: StoredService,
  companyEnvIds: readonly string[],
  agents: ReadonlyMap<string, StoredAgent>,
): NotRunningReason | null {
  if (runEnvIdsOf(check, service, companyEnvIds).length === 0) return 'no_environments';
  if (check.kind === 'heartbeat') return null;
  const agentIds = agentIdsOf(check.runFrom);
  // A cloud location runs it (and a list without any location is refused by the database for every kind but heartbeat).
  if (agentIds.length < check.runFrom.length || agentIds.length === 0) return null;
  const existing = agentIds.map((id) => agents.get(id)).filter((agent): agent is StoredAgent => agent !== undefined);
  if (existing.length === 0) return 'agent_removed';
  return existing.some((agent) => agent.status === 'online') ? null : 'agent_offline';
}
