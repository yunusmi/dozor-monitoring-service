// Agents (T3, T-070): the REST endpoints of agents and the agent gateway `wss://<host>/agent`. See README.md here.
import { Module, type Type } from '@nestjs/common';
import type { ApiDatabase, Logger } from '../../app/index.ts';
import { DATABASE, LOGGER } from '../../app/index.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { AgentsController, INSTALL_SETTINGS } from './agents.controller.ts';
import { AGENT_COMMANDS, AgentCommands } from './commands.ts';
import { AGENT_PARAMS, AGENT_STATUS, AGENT_STORE, defineAgentGateway, type StatusListener } from './gateway.ts';
import { installSettingsFrom } from './install.ts';
import { type AgentParams, INTERIM_AGENT_PARAMS } from './params.ts';
import { AGENT_REGISTRY, AgentRegistry } from './registry.ts';
import { AgentStore, type ResultEngine } from './store.ts';

export interface AgentsModuleOptions {
  readonly params?: AgentParams;
  /**
   * The incident engine for agent results. DESIGN QUESTION of T-070: it lives in apps/worker (IncidentEngine), which the API cannot
   * import; until it moves to a package the API module runs with null (results are stored, no rounds or incidents from them).
   */
  readonly engine?: ResultEngine | null;
}

export function defineAgentsModule(options: AgentsModuleOptions = {}): Type<unknown> {
  const params = options.params ?? INTERIM_AGENT_PARAMS;
  const engine = options.engine ?? null;
  class AgentsModule {}
  Module({
    controllers: [AgentsController],
    providers: [
      { provide: AGENT_PARAMS, useValue: params },
      // The environment is read when the application is created, not when this file is imported.
      { provide: INSTALL_SETTINGS, useFactory: () => installSettingsFrom(process.env) },
      { provide: AGENT_REGISTRY, useFactory: () => new AgentRegistry() },
      { provide: AGENT_COMMANDS, useFactory: (registry: AgentRegistry) => new AgentCommands(registry), inject: [AGENT_REGISTRY] },
      { provide: AGENT_STORE, useFactory: (db: ApiDatabase) => new AgentStore(db, params, engine), inject: [DATABASE] },
      {
        provide: AGENT_STATUS,
        useFactory: (realtime: Realtime | undefined, logger: Logger): StatusListener =>
          (agent, status, at) => {
            try {
              // The change is committed already (the store's scope resolved): a fact for the panel, never paging.
              realtime?.publishCommitted({ type: 'agent.status', org_id: agent.orgId, env_id: null, at: new Date(at).toISOString(), data: { agent_id: agent.agentId, status } });
            } catch (error) {
              logger.error('agents.status_publish_failed', error);
            }
          },
        inject: [{ token: REALTIME, optional: true }, LOGGER],
      },
      defineAgentGateway(),
    ],
    // check.run_now for other modules (commands.ts).
    exports: [AGENT_COMMANDS],
  })(AgentsModule);
  return AgentsModule;
}

export const apiModule = { name: 'agents', module: defineAgentsModule() };
