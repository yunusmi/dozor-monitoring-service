import { z } from 'zod';
import { AgentDiscoveryConsent } from './discovery-networks.ts';
import { AgentStatusValue, NONE, Name, NoContent, ServiceType, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/** The agent result message between the API and the worker, its queue and bounds (T-318). */
export * from './result-queue.ts';
/** The networks discovery may scan and the consent of `POST /agents` (T-412). */
export * from './discovery-networks.ts';

export const AgentStatus = AgentStatusValue;

export const Agent = z.object({
  id: Uuid,
  name: Name,
  version: text(64).nullable(),
  env_ids: list(Uuid, 100),
  last_seen_at: Timestamp.nullable(),
  ip: text(64).nullable(),
  status: AgentStatus,
});
/** `discovery` absent: no consent, the install commands leave discovery off. Present: they turn it on for these networks only. */
export const CreateAgentRequest = z.strictObject({ name: Name, env_ids: z.array(Uuid).min(1).max(100), discovery: AgentDiscoveryConsent.optional() });
/** Install commands for the three ways to run the agent. */
export const AgentInstall = z.object({ docker: text(4096), helm: text(4096), binary: text(4096) });
/** The only response with the agent token (`dz_agent_...`): shown once, only its hash is stored. */
export const CreatedAgent = z.object({ agent: Agent, token: text(256, 1), install: AgentInstall });

/** At most this many services an agent reports as found (the protocol's discover.result has at most 1000 items). */
export const MAX_AGENT_DISCOVERIES = 1000;

/** A service the agent found in its networks (agent protocol `discover.result` item; the host in lower case). */
export const AgentDiscovery = z.object({ kind: ServiceType, host: text(253, 1), port: z.int().min(1).max(65535) });
/**
 * What an agent found last (onboarding O4, "автообнаружение"). `discovered_at` null: the agent has reported nothing yet (discovery off,
 * still scanning, or an agent version without it); a time with no items: it looked and found nothing. A new report replaces the list.
 */
export const AgentDiscoveries = z.object({
  agent_id: Uuid,
  discovered_at: Timestamp.nullable(),
  items: list(AgentDiscovery, MAX_AGENT_DISCOVERIES),
});

/** Agents */
export const agentsList = defineEndpoint({ ...NONE, id: 'agents.list', action: 'view', method: 'GET', path: '/api/v1/agents', auth: USER, response: list(Agent, 1000), summary: 'Agents' });

/** Register an agent; the token is shown once */
export const agentsCreate = defineEndpoint({ ...NONE, id: 'agents.create', action: 'agents.manage', minRole: 'admin', storeResponse: false, method: 'POST', path: '/api/v1/agents', auth: USER, body: CreateAgentRequest, response: CreatedAgent, summary: 'Register an agent; the token is shown once' });

/** Remove an agent */
export const agentsDelete = defineEndpoint({ ...NONE, id: 'agents.delete', action: 'agents.manage', minRole: 'admin', method: 'DELETE', path: '/api/v1/agents/{id}', auth: USER, params: z.strictObject({ id: Uuid }), response: NoContent, status: 204, summary: 'Remove an agent' });

/** Services the agent found in its networks */
export const agentsDiscoveries = defineEndpoint({ ...NONE, id: 'agents.discoveries', action: 'view', method: 'GET', path: '/api/v1/agents/{id}/discoveries', auth: USER, params: z.strictObject({ id: Uuid }), response: AgentDiscoveries, summary: 'Services the agent found in its networks' });

export const endpoints = [agentsList, agentsCreate, agentsDelete, agentsDiscoveries] as const;
