import { toClient } from '@dozor/contracts/common';
import { Agent, CreatedAgent, agentsList } from '@dozor/contracts/agents';
import { environmentsList } from '@dozor/contracts/environments';
import type { useApi } from '../../app/public';

/**
 * T3 (agents of the company) reads and changes data through this interface. The HTTP source is typed by the `agents` schemas of
 * packages/contracts (read tolerantly: `toClient` turns an unknown enum value into a plain string, so an unknown status is shown as
 * unknown, never a crash). The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has (API.md, packages/contracts/src/agents):
 *   GET    /agents                -> Agent[]                              any member
 *   POST   /agents  {name, env_ids, discovery?} -> CreatedAgent {agent, token, install}   admin; the ONLY answer with the token `dz_agent_...`
 *   DELETE /agents/{id}           -> 204                                  admin
 *   GET    /environments          -> Environment[]                        the environments to pick for a new agent
 *
 * The agent is company-level (rbac.ts `agents.manage`): writes need an administrator without an environment restriction (Q-51).
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides; packages/contracts is not edited here):
 *   1. Checks without their agent (Q-62: a check left without its agent or environments is kept and shown as not running, with the
 *      reason, never deleted): GET /checks/not-running -> {items: NotRunningCheck[], truncated}, viewer (`truncated`: the server has more than it sent; the screen says only the first ones are listed, T-167). `reason` is one of NOT_RUNNING_REASONS;
 *      an unknown reason is shown as "unknown reason", the check stays in the list.
 *   2. The `install` strings of the answer of POST /agents are NOT shown: they may carry the token in a `-e DOZOR_TOKEN=` flag,
 *      which stays in `docker inspect` and the shell history (infra/agent/README.md). The commands are built in install.ts
 *      from README, with the token in a file, DOZOR_ALLOW_CIDRS (required) and DOZOR_REGION.
 *   3. The Agent has no check count, ping time or `where` (the mockup T3 shows them): the screen shows what the contract has.
 *   4. Allowed networks and region are not sent to the server: they only shape the install commands. The discovery consent IS sent
 *      (`discovery: {cidrs}`, T-412, as O4 sends it), so the server checks the same networks again (T-414).
 */
export type AgentRow = ReturnType<typeof AGENT.parse>;
export interface AgentEnvironment {
  readonly id: string;
  readonly name: string;
  readonly key: string;
}
/** The reasons of the contract (`NOT_RUNNING_REASONS` of @dozor/contracts/checks); `domain_revoked`: T-353, Q-123 (cloud runs paused). */
export const NOT_RUNNING_REASONS = ['agent_removed', 'agent_offline', 'no_environments', 'domain_revoked'] as const;
export interface NotRunningCheck {
  readonly id: string;
  readonly name: string;
  readonly serviceName: string;
  /** As the server sent it: a value newer than this list is an unknown reason. */
  readonly reason: string;
}
/** The checks that run nowhere, and whether the server had more than it sent. */
export interface NotRunningList {
  readonly items: readonly NotRunningCheck[];
  readonly truncated: boolean;
}
/** What POST /agents answers: the agent apart from the token. The token goes to the one dialog that shows it. */
export interface IssuedAgent {
  readonly agent: AgentRow;
  readonly token: string;
}
export interface CreateAgentInput {
  readonly name: string;
  readonly envIds: readonly string[];
  /** null: no consent, the request carries no `discovery`. Otherwise the person allowed discovery for exactly these networks. */
  readonly discovery: { readonly cidrs: readonly string[] } | null;
}

/** `key` is the Idempotency-Key of the user ACTION (the same for every retry of it). */
export interface AgentsSource {
  listAgents(signal: AbortSignal): Promise<readonly AgentRow[]>;
  listEnvironments(signal: AbortSignal): Promise<readonly AgentEnvironment[]>;
  listNotRunning(signal: AbortSignal): Promise<NotRunningList>;
  createAgent(input: CreateAgentInput, key: string): Promise<IssuedAgent>;
  deleteAgent(id: string): Promise<void>;
}

const AGENT = toClient(Agent);
const AGENTS = toClient(agentsList.response);
const CREATED = toClient(CreatedAgent);
const ENVIRONMENTS = toClient(environmentsList.response);
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
/** A list answers `[...]` or `{items: [...]}`; anything else is an error shown with a retry. */
function rows(raw: unknown): unknown {
  return isRecord(raw) && 'items' in raw ? raw['items'] : raw;
}

export function parseAgents(raw: unknown): AgentRow[] {
  return [...AGENTS.parse(rows(raw))];
}
const text = (v: unknown, max: number): string => {
  if (typeof v !== 'string' || v.length > max) throw new TypeError('not-running checks: a field is not a short string');
  return v;
};

export function parseNotRunning(raw: unknown): NotRunningCheck[] {
  const list = rows(raw);
  if (!Array.isArray(list) || list.length > 5000) throw new TypeError('not-running checks: the answer is not a list');
  return list.map((row: unknown) => {
    if (!isRecord(row)) throw new TypeError('not-running checks: a row is not an object');
    const id = text(row['id'], 64);
    if (id === '') throw new TypeError('not-running checks: no id');
    return { id, name: text(row['name'], 200), serviceName: text(row['service_name'], 200), reason: text(row['reason'], 64) };
  });
}
/** The answer of GET /checks/not-running; only `truncated: true` says there are more (a missing or odd flag says nothing more). */
export function parseNotRunningList(raw: unknown): NotRunningList {
  return { items: parseNotRunning(raw), truncated: isRecord(raw) && raw['truncated'] === true };
}
export function parseEnvironments(raw: unknown): AgentEnvironment[] {
  return ENVIRONMENTS.parse(rows(raw)).map((e) => ({ id: e.id, name: e.name, key: e.key }));
}
/** The token lives only in the object this returns; the caller must not put it anywhere but the dialog that shows it. */
export function parseCreatedAgent(raw: unknown): IssuedAgent {
  const created = CREATED.parse(raw);
  return { agent: AGENT.parse(created.agent), token: created.token };
}

export function createHttpAgentsSource(api: ReturnType<typeof useApi>): AgentsSource {
  return {
    listAgents: (signal) => api.request({ path: '/agents', signal, parse: parseAgents }),
    listEnvironments: (signal) => api.request({ path: '/environments', signal, parse: parseEnvironments }),
    listNotRunning: (signal) => api.request({ path: '/checks/not-running', signal, parse: parseNotRunningList }),
    createAgent: (input, key) =>
      api.request({ method: 'POST', idempotencyKey: key, path: '/agents', body: { name: input.name, env_ids: input.envIds, ...(input.discovery === null ? {} : { discovery: { cidrs: input.discovery.cidrs } }) }, parse: parseCreatedAgent }),
    deleteAgent: (id) => api.request({ method: 'DELETE', path: `/agents/${encodeURIComponent(id)}`, parse: () => undefined }),
  };
}
