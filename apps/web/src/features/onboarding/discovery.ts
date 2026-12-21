// O4 "Найдено в сети агента": what a found item looks like and what its «добавить» creates. Pure; the card is DiscoveredCard.tsx.
import { can } from '@dozor/core/config';
import { subjectOf, type Actor } from '../../app/public';
import {
  checkBodyIsValid,
  isServiceKind,
  PRODUCTION_KEY,
  serviceBodyIsValid,
  type AgentTcpCheckBody,
  type CreateServiceBody,
  type DiscoveredEntry,
} from './contract';

/** How often the card asks again while the agent has reported nothing, and for how long before it offers "check again". */
export const DISCOVERY_POLL_MS = 10_000;
export const DISCOVERY_MAX_WAIT_MS = 3 * 60 * 1000;
/** Rows shown before "show all": the card is a side column, the list may hold up to 1000 items. */
export const DISCOVERY_SHOWN = 8;

/**
 * The mockup's «добавить» (T-391, open for the owner, see source.ts item 5): which check, which environment, which name. One constant so
 * a decision of the owner changes one place.
 */
export const DISCOVERY_QUICK_ADD = {
  /** The only check that needs nothing but host and port: reachability of the port, from the agent that found it. */
  checkKind: 'tcp',
  /** The environment of the service: production when the agent serves it, else the first environment of the agent (company order). */
  envPreference: PRODUCTION_KEY,
} as const;

/** `host:port`, an IPv6 host in brackets (the way an address is written). */
export function addressOf(item: Pick<DiscoveredEntry, 'host' | 'port'>): string {
  return item.host.includes(':') ? `[${item.host}]:${String(item.port)}` : `${item.host}:${String(item.port)}`;
}

/** The identity of a found item in the card (kind, host and port: the server merges repeats of the three). */
export const itemKey = (item: DiscoveredEntry): string => `${item.kind}\u0000${item.host}\u0000${String(item.port)}`;

interface Env {
  readonly id: string;
  readonly key: string;
}

/** The environment a found service is added to (DISCOVERY_QUICK_ADD.envPreference), or null when the agent serves none the screen knows. */
export function discoveryEnvOf(agentEnvIds: readonly string[], companyEnvs: readonly Env[]): string | null {
  const served = companyEnvs.filter((e) => agentEnvIds.includes(e.id));
  return (served.find((e) => e.key === DISCOVERY_QUICK_ADD.envPreference) ?? served[0])?.id ?? null;
}

export interface QuickAdd {
  readonly service: CreateServiceBody;
  readonly check: AgentTcpCheckBody;
}

/**
 * What «добавить» sends for a found item, or null when it cannot be offered: a kind this client does not know, no environment, or a
 * body the contract refuses (a host that is not a host name or an address, a name over 120 characters). The server judges the host
 * again (the README of the agents module: a found host is only a hint of the agent).
 */
export function quickAddOf(item: DiscoveredEntry, agentId: string, envId: string | null): QuickAdd | null {
  if (envId === null || !isServiceKind(item.kind)) return null;
  const service: CreateServiceBody = { name: addressOf(item), type: item.kind, envs: [{ env_id: envId, base_url: null, enabled: true }] };
  const check: AgentTcpCheckBody = { kind: DISCOVERY_QUICK_ADD.checkKind, config: { host: item.host, port: item.port }, run_from: [`agent:${agentId}`], min_locations: 1 };
  return serviceBodyIsValid(service) && checkBodyIsValid(check) ? { service, check } : null;
}

/** May the person see what an agent found: `agents.discoveries` is `view` with company reach (a limited member is refused). */
export const canSeeDiscoveries = (actor: Actor): boolean => can(subjectOf(actor), 'view');

/** May the person add a found service with its check in this environment (`services.manage` and `checks.manage`, engineer and up). */
export function canAddDiscovered(actor: Actor, envId: string | null): boolean {
  if (envId === null) return false;
  const subject = subjectOf(actor);
  return can(subject, 'services.manage', { envIds: [envId] }) && can(subject, 'checks.manage', { envIds: [envId] });
}
