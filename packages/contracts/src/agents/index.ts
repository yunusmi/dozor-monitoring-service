import { z } from 'zod';
import { AgentStatusValue, NONE, Name, NoContent, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/** The agent result message between the API and the worker, its queue and bounds (T-318). */
export * from './result-queue.ts';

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
export const CreateAgentRequest = z.strictObject({ name: Name, env_ids: z.array(Uuid).min(1).max(100) });
/** Install commands for the three ways to run the agent. */
export const AgentInstall = z.object({ docker: text(4096), helm: text(4096), binary: text(4096) });
/** The only response with the agent token (`dz_agent_...`): shown once, only its hash is stored. */
export const CreatedAgent = z.object({ agent: Agent, token: text(256, 1), install: AgentInstall });

/** Agents */
export const agentsList = defineEndpoint({ ...NONE, id: 'agents.list', action: 'view', method: 'GET', path: '/api/v1/agents', auth: USER, response: list(Agent, 1000), summary: 'Agents' });

/** Register an agent; the token is shown once */
export const agentsCreate = defineEndpoint({ ...NONE, id: 'agents.create', action: 'agents.manage', minRole: 'admin', storeResponse: false, method: 'POST', path: '/api/v1/agents', auth: USER, body: CreateAgentRequest, response: CreatedAgent, summary: 'Register an agent; the token is shown once' });

/** Remove an agent */
export const agentsDelete = defineEndpoint({ ...NONE, id: 'agents.delete', action: 'agents.manage', minRole: 'admin', method: 'DELETE', path: '/api/v1/agents/{id}', auth: USER, params: z.strictObject({ id: Uuid }), response: NoContent, status: 204, summary: 'Remove an agent' });

export const endpoints = [agentsList, agentsCreate, agentsDelete] as const;
