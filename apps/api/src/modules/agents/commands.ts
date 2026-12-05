// Commands of the server to a connected agent, for other modules (exported by the agents module as AGENT_COMMANDS).
//
// `check.run_now` (API.md agent protocol): only through the live connection of the agent in THIS process, only when the company
// matches and the check is in the agent's config.sync (session.ts runNow). Not covered (T-218 report): an endpoint that triggers it
// (no contract yet) and an agent connected to another API process (needs a fan-out, e.g. RabbitMQ): both answer `not_connected`.
import type { AgentRegistry, RunNowOutcome } from './registry.ts';

export const AGENT_COMMANDS = Symbol('dozor.agents.commands');

export class AgentCommands {
  constructor(private readonly registry: AgentRegistry) {}

  /** Asks agent `agentId` of company `orgId` to run check `checkId` once now. */
  runNow(orgId: string, agentId: string, checkId: string): Promise<RunNowOutcome> {
    const connection = this.registry.get(agentId.toLowerCase());
    // A connection of another company's agent is never asked (agent ids are unique, this is the second wall).
    if (connection === undefined || connection.agent.orgId !== orgId.toLowerCase()) return Promise.resolve('not_connected');
    return connection.runNow(checkId);
  }
}
