import { ApiError } from '../../app/public';
import type { AgentEnvironment, AgentRow, AgentsSource, CreateAgentInput, IssuedAgent, NotRunningCheck } from './source';

export interface FakeAgents extends AgentsSource {
  readonly calls: string[];
  /** What each createAgent was given, in order (the consent to discovery included). */
  readonly created: CreateAgentInput[];
  readonly agents: AgentRow[];
  readonly notRunning: NotRunningCheck[];
}

export interface FakeAgentsOptions {
  agents?: readonly AgentRow[];
  environments?: readonly AgentEnvironment[];
  notRunning?: readonly NotRunningCheck[];
  /** The server had more checks that run nowhere than it sent. */
  notRunningTruncated?: boolean;
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
  delayMs?: number;
  /** The token of the next agent (a test needs to know what to look for). */
  tokenValue?: string;
}

export const ENV_PROD = '11111111-1111-4111-8111-111111111111';
export const ENV_STAGING = '22222222-2222-4222-8222-222222222222';
export const ENV_DEV = '33333333-3333-4333-8333-333333333333';

export const SAMPLE_ENVIRONMENTS: readonly AgentEnvironment[] = [
  { id: ENV_PROD, name: 'production', key: 'production' },
  { id: ENV_STAGING, name: 'staging', key: 'staging' },
  { id: ENV_DEV, name: 'development', key: 'development' },
];

export function sampleAgents(now = Date.now()): AgentRow[] {
  return [
    { id: 'a1111111-1111-4111-8111-111111111111', name: 'acme-dc-1', version: 'v0.9.2', env_ids: [ENV_PROD, ENV_STAGING], last_seen_at: new Date(now - 5_000).toISOString(), ip: '10.0.4.2', status: 'online' },
    { id: 'a2222222-2222-4222-8222-222222222222', name: 'acme-dc-2', version: 'v0.9.2', env_ids: [ENV_PROD], last_seen_at: new Date(now - 8_000).toISOString(), ip: '10.0.5.2', status: 'online' },
    { id: 'a3333333-3333-4333-8333-333333333333', name: 'dev-box', version: 'v0.8.0', env_ids: [ENV_DEV], last_seen_at: new Date(now - 14 * 60_000).toISOString(), ip: null, status: 'offline' },
  ];
}

export const SAMPLE_NOT_RUNNING: readonly NotRunningCheck[] = [
  { id: 'c1111111-1111-4111-8111-111111111111', name: 'postgres :5432', serviceName: 'postgresql', reason: 'agent_removed' },
];

/** Stand-in for the missing server (tests, the demo mode): an in-memory company that follows the same rules as the screens. */
export function createFakeAgentsSource(options: FakeAgentsOptions = {}): FakeAgents {
  const agents = [...(options.agents ?? sampleAgents())];
  const notRunning = [...(options.notRunning ?? SAMPLE_NOT_RUNNING)];
  const environments = options.environments ?? SAMPLE_ENVIRONMENTS;
  const calls: string[] = [];
  const created: CreateAgentInput[] = [];
  let counter = 0;

  async function enter(call: string): Promise<void> {
    calls.push(call);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  }

  return {
    calls,
    created,
    agents,
    notRunning,
    async listAgents() {
      await enter('listAgents');
      return agents.map((a) => ({ ...a }));
    },
    async listEnvironments() {
      await enter('listEnvironments');
      return environments.map((e) => ({ ...e }));
    },
    async listNotRunning() {
      await enter('listNotRunning');
      return { items: notRunning.map((c) => ({ ...c })), truncated: options.notRunningTruncated === true };
    },
    async createAgent(input: CreateAgentInput): Promise<IssuedAgent> {
      await enter('createAgent');
      created.push(input);
      counter += 1;
      const agent: AgentRow = { id: `a9${String(counter).padStart(6, '0')}-9999-4999-8999-999999999999`, name: input.name, version: null, env_ids: [...input.envIds], last_seen_at: null, ip: null, status: 'offline' };
      agents.push(agent);
      return { agent: { ...agent }, token: options.tokenValue ?? `dz_agent_demo${counter}` };
    },
    async deleteAgent(id: string) {
      await enter('deleteAgent');
      const i = agents.findIndex((a) => a.id === id);
      if (i < 0) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
      const [gone] = agents.splice(i, 1);
      // Q-62: the checks of the agent stay, shown as not running
      notRunning.push({ id: `c9${String(counter++).padStart(6, '0')}-9999-4999-8999-999999999999`, name: `${gone?.name ?? ''} check`, serviceName: 'demo', reason: 'agent_removed' });
    },
  };
}
