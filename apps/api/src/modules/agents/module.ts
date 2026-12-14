// Agents (T3, T-070): the REST endpoints of agents and the agent gateway `wss://<host>/agent`. See README.md here.
import { Global, Module, type Type } from '@nestjs/common';
import type { ApiDatabase, Logger } from '../../app/index.ts';
import { AMQP_URL, DATABASE, FoundationError, LOGGER } from '../../app/index.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { AgentsController, INSTALL_SETTINGS } from './agents.controller.ts';
import { CommandRelay, type CommandRelayOptions } from './command-relay.ts';
import { AGENT_COMMANDS, AgentCommands } from './commands.ts';
import { AGENT_PARAMS, AGENT_RESULTS, AGENT_STATUS, AGENT_STORE, defineAgentGateway, type StatusListener } from './gateway.ts';
import { AgentResults, type HandoffOptions, ResultHandoff } from './handoff.ts';
import { installSettingsFrom } from './install.ts';
import { type AgentParams, INTERIM_AGENT_PARAMS } from './params.ts';
import { AGENT_REGISTRY, AgentRegistry } from './registry.ts';
import { AgentStore, type ResultEngine } from './store.ts';

export interface AgentsModuleOptions {
  readonly params?: AgentParams;
  /**
   * The engine of results the store writes itself (only without a broker, see `results`; tests). The incident engine lives in the
   * worker: with a broker, results go there (T-215) and this is not used.
   */
  readonly engine?: ResultEngine | null;
  /**
   * The broker results are handed to the worker through (handoff.ts). Default: AMQP_URL of the config (the AMQP_URL token of the
   * foundation, T-173). null, or no AMQP_URL: the store writes results itself, without rounds or incidents (logged once at start as
   * agents.results_engine_off).
   */
  readonly results?: Pick<HandoffOptions, 'url' | 'confirmTimeoutMs' | 'backoff'> | null;
  /**
   * The relay of `check.run_now` to the API process that holds the agent's connection (command-relay.ts, T-253). Default: AMQP_URL of
   * the config (the AMQP_URL token). null, or no AMQP_URL: run_now reaches only the connections of this process (one API process).
   */
  readonly commands?: Pick<CommandRelayOptions, 'url' | 'replyTimeoutMs' | 'backoff' | 'connect'> | null;
}

/**
 * What the broker settings are read from: AMQP_URL of the config (the AMQP_URL token, already checked by config.ts) and NODE_ENV of the
 * process. Never process.env for the broker itself (T-173).
 */
export interface BrokerSource {
  readonly AMQP_URL?: string | undefined;
  readonly NODE_ENV?: string | undefined;
}

/** The broker source of the module: the AMQP_URL token and NODE_ENV. */
function brokerSource(amqpUrl: string | null): BrokerSource {
  return { AMQP_URL: amqpUrl ?? undefined, NODE_ENV: process.env['NODE_ENV'] };
}

/** The command relay settings: `commands` as given, or AMQP_URL of the config, or none. */
export function commandSettings(
  commands: AgentsModuleOptions['commands'],
  env: BrokerSource,
): Pick<CommandRelayOptions, 'url' | 'replyTimeoutMs' | 'backoff' | 'connect'> | null {
  if (commands !== undefined) return commands;
  const url = env['AMQP_URL'];
  if (url === undefined || url === '') return null;
  if (!/^amqps?:\/\//.test(url)) throw new FoundationError('AMQP_URL must be an amqp:// or amqps:// URL');
  return { url };
}

/**
 * The handoff settings: `results` as given, or AMQP_URL of the config, or none. In production (NODE_ENV=production) AMQP_URL is
 * required: without it agent results would be stored without the incident engine, so a failing agent check would never page anyone.
 */
export function handoffSettings(
  results: AgentsModuleOptions['results'],
  env: BrokerSource,
): Pick<HandoffOptions, 'url' | 'confirmTimeoutMs' | 'backoff'> | null {
  if (results !== undefined) return results;
  const url = env['AMQP_URL'];
  if (url === undefined || url === '') {
    if (env['NODE_ENV'] === 'production') throw new FoundationError('AMQP_URL is required in production: agent results reach the incident engine only through the broker');
    return null;
  }
  if (!/^amqps?:\/\//.test(url)) throw new FoundationError('AMQP_URL must be an amqp:// or amqps:// URL');
  return { url };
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
      {
        // check.run_now: this process, else (with a broker) the process holding the agent's connection. The relay starts and stops
        // with the application (AgentCommands onModuleInit / onApplicationShutdown).
        provide: AGENT_COMMANDS,
        useFactory: (registry: AgentRegistry, logger: Logger, amqpUrl: string | null): AgentCommands => {
          const settings = commandSettings(options.commands, brokerSource(amqpUrl));
          return new AgentCommands(registry, { relay: settings === null ? null : new CommandRelay(settings, logger) });
        },
        inject: [AGENT_REGISTRY, LOGGER, AMQP_URL],
      },
      { provide: AGENT_STORE, useFactory: (db: ApiDatabase) => new AgentStore(db, params, engine), inject: [DATABASE] },
      {
        // NODE_ENV is read when the application is created, not when this file is imported.
        provide: AGENT_RESULTS,
        useFactory: (logger: Logger, amqpUrl: string | null): AgentResults => {
          const settings = handoffSettings(options.results, brokerSource(amqpUrl));
          if (settings === null) logger.warn('agents.results_engine_off', {});
          return new AgentResults(settings === null ? null : new ResultHandoff({ ...settings, logger }), params);
        },
        inject: [LOGGER, AMQP_URL],
      },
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
    // check.run_now for other modules (commands.ts): global, so POST /checks/{id}/run of the checks module reaches it without importing
    // this module (an import would bind the routes of AgentsController twice, bootstrap.ts collectRoutes).
    exports: [AGENT_COMMANDS],
  })(AgentsModule);
  Global()(AgentsModule);
  return AgentsModule;
}

export const apiModule = { name: 'agents', module: defineAgentsModule() };
