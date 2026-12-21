// Q-62 (answered): a check left without environments or without its agent stays, shown as not running with the reason, never deleted.
// A check runs nowhere when
//  - `no_environments`: none of its environments is an enabled, live (not archived) environment of its service (its own list, or
//    those of the service when it has none);
//  - `domain_revoked` (T-353, Q-123): its cloud runs are paused because the confirmation of its domain ended and it is over the limits of
//    unconfirmed domains; agent locations of it, if any, keep running (the owner wants it shown all the same);
//  - `agent_removed` / `agent_offline`: it runs on agents only and none of them can run it: no listed agent exists any more
//    (`agent_removed`), or the ones that exist are offline (`agent_offline`). A check with a cloud location always runs.
// A heartbeat has no locations: only its environments count.
import type { NOT_RUNNING_REASONS } from '@dozor/contracts/checks';
import { runEnvIdsOf as coreRunEnvIdsOf } from '@dozor/core/checks';
import type { ReasonService, StoredAgent, StoredCheck } from './store.ts';
import { agentIdsOf } from './validate.ts';

type NotRunningReason = (typeof NOT_RUNNING_REASONS)[number];

/** The environments a check runs in now: its own list (or the service's), enabled rows of its service, live environments (core). */
export function runEnvIdsOf(check: Pick<StoredCheck, 'envIds'>, service: Pick<ReasonService, 'envs'>, companyEnvIds: readonly string[]): string[] {
  return coreRunEnvIdsOf(check, service, companyEnvIds);
}

/** `cloudPaused`: the check's cloud runs are paused (checks.cloud_paused_reason is set). */
export function notRunningReason(
  check: Pick<StoredCheck, 'kind' | 'envIds' | 'runFrom'>,
  service: Pick<ReasonService, 'envs'>,
  companyEnvIds: readonly string[],
  agents: ReadonlyMap<string, StoredAgent>,
  cloudPaused = false,
): NotRunningReason | null {
  if (runEnvIdsOf(check, service, companyEnvIds).length === 0) return 'no_environments';
  if (check.kind === 'heartbeat') return null;
  if (cloudPaused) return 'domain_revoked';
  const agentIds = agentIdsOf(check.runFrom);
  // A cloud location runs it (and a list without any location is refused by the database for every kind but heartbeat).
  if (agentIds.length < check.runFrom.length || agentIds.length === 0) return null;
  const existing = agentIds.map((id) => agents.get(id)).filter((agent): agent is StoredAgent => agent !== undefined);
  if (existing.length === 0) return 'agent_removed';
  return existing.some((agent) => agent.status === 'online') ? null : 'agent_offline';
}
