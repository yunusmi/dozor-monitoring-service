// `wss://<region host>/agent` (API.md, contracts agent-protocol): the gateway of agents on the ws adapter of the API.
//
// - The token is checked BEFORE the upgrade (verifyClient): a missing or wrong token is answered 401 and no WebSocket is opened (the
//   agent backs off on 401/403). A full process (registry.maxConnections) answers 503 the same way. The address limit of HTTP applies to every upgrade (429).
// - maxPayload 512 KiB: ws closes a connection with a larger frame (1009) before anything reads it. No compression.
// - autoPong false: the pong is the acknowledgement of stored results (session.ts).
// - The adapter of Nest reads every frame of a gateway's clients with JSON.parse (its default message parser), even for a gateway
//   without message handlers. JSON.parse is exactly what agent messages must never reach (bounded-json.ts), so the session takes the
//   frames with `on('message')` and the client refuses the adapter's `addEventListener('message')` registration.
import type { IncomingMessage } from 'node:http';
import { Inject, type OnModuleDestroy, type Type } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { type OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets';
import { addressKey, CLOCK, type Clock, LIMITERS, LOGGER, type Logger, type RequestLimiters } from '../../app/index.ts';
import { trustOf, upgradeAddress } from '../ws/address.ts';
import type { AgentParams } from './params.ts';
import { MAX_AGENT_MESSAGE_BYTES } from './protocol.ts';
import { AGENT_CLOSE, AGENT_REGISTRY, type AgentRegistry } from './registry.ts';
import type { AgentResults } from './handoff.ts';
import { AgentSession, type AgentSocket } from './session.ts';
import type { AgentPrincipal, AgentStore } from './store.ts';

export const AGENT_STORE = Symbol('dozor.agents.store');
export const AGENT_PARAMS = Symbol('dozor.agents.params');
export const AGENT_STATUS = Symbol('dozor.agents.status');
/** Where results go (handoff.ts AgentResults): the broker for the worker; without a sink the store writes them (no incident engine). */
export const AGENT_RESULTS = Symbol('dozor.agents.results');
export const AGENT_PATH = '/agent';

export type StatusListener = (agent: AgentPrincipal, status: 'online' | 'offline', at: number) => void;

interface UpgradeInfo {
  readonly req: IncomingMessage;
}
type Verdict = (result: boolean, code?: number, message?: string) => void;

/** A client of the adapter: a ws WebSocket. */
export interface GatewayClient extends AgentSocket {
  addEventListener(type: string, listener: unknown, options?: unknown): void;
}

/** The adapter must not read frames of an agent (see the header): its 'message' registration is refused on this client only. */
export function shieldFromAdapter(client: Pick<GatewayClient, 'addEventListener'>): void {
  const original = client.addEventListener.bind(client);
  Object.defineProperty(client, 'addEventListener', {
    configurable: true,
    value: (type: string, listener: unknown, options?: unknown): void => {
      if (type !== 'message') original(type, listener, options);
    },
  });
}

/** A gateway class bound to a holder that the instance fills (verifyClient is decorator metadata, made before any instance). */
export function defineAgentGateway(): Type<unknown> {
  const holder: { verify: ((request: IncomingMessage) => Promise<number | null>) | null } = { verify: null };
  const principals = new WeakMap<IncomingMessage, AgentPrincipal>();

  class AgentGateway implements OnGatewayConnection, OnModuleDestroy {
    constructor(
      @Inject(AGENT_STORE) private readonly store: AgentStore,
      @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
      @Inject(AGENT_PARAMS) private readonly params: AgentParams,
      @Inject(AGENT_STATUS) private readonly status: StatusListener,
      @Inject(LIMITERS) private readonly limiters: RequestLimiters,
      @Inject(LOGGER) private readonly logger: Logger,
      @Inject(CLOCK) private readonly clock: Clock,
      @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
      // Last, so that the order of the others stays (a test constructs the gateway by position); optional for the same reason.
      @Inject(AGENT_RESULTS) private readonly results?: AgentResults,
    ) {
      holder.verify = (request) => this.verify(request);
    }

    private address(request: IncomingMessage): string | undefined {
      return upgradeAddress(request, trustOf(this.adapterHost.httpAdapter.getInstance()));
    }

    /** null: accepted; else the HTTP status of the refusal. */
    private async verify(request: IncomingMessage): Promise<number | null> {
      if (this.limiters.address.hit(addressKey(this.address(request)), this.clock().getTime()) !== null) return 429;
      const header = request.headers.authorization;
      let agent: AgentPrincipal | null;
      try {
        agent = await this.store.authenticate(typeof header === 'string' ? header : undefined);
      } catch (error) {
        this.logger.error('agents.authentication_failed', error);
        return 503;
      }
      if (agent === null) return 401;
      // A process that holds as many connections as it may (registry.maxConnections) opens no socket for one more: 503 before the
      // upgrade, so nothing of the agent is read. The agent backs off on it as on any failed upgrade; one that has a connection here
      // may replace it. session.start() checks again (the race between this answer and the upgrade).
      if (this.registry.full(agent.agentId)) {
        const count = this.registry.noteRefused(this.clock().getTime());
        if (count !== null) this.logger.warn('agents.connections_refused', { count, max: this.registry.maxConnections });
        return 503;
      }
      if (this.limiters.caller.hit(`agent:${agent.agentId}`, this.clock().getTime()) !== null) return 429;
      principals.set(request, agent);
      return null;
    }

    handleConnection(client: GatewayClient, request: IncomingMessage): void {
      shieldFromAdapter(client);
      const agent = principals.get(request);
      principals.delete(request);
      if (agent === undefined) {
        client.close(AGENT_CLOSE.removed, 'unauthenticated');
        return;
      }
      const address = this.address(request);
      const results = this.results?.sink ?? null;
      const session = new AgentSession(client, agent, address === undefined ? null : address.replace(/^::ffff:/, ''), {
        store: this.store,
        registry: this.registry,
        logger: this.logger,
        params: this.params,
        now: () => this.clock().getTime(),
        onStatus: this.status,
        ...(results === null ? {} : { results }),
      });
      session.start();
    }

    onModuleDestroy(): void {
      this.registry.stop();
    }
  }

  const verifyClient = (info: UpgradeInfo, done: Verdict): void => {
    const verify = holder.verify;
    if (verify === null) {
      done(false, 503);
      return;
    }
    verify(info.req).then(
      (status) => (status === null ? done(true) : done(false, status)),
      () => done(false, 503),
    );
  };
  WebSocketGateway({ path: AGENT_PATH, maxPayload: MAX_AGENT_MESSAGE_BYTES, autoPong: false, perMessageDeflate: false, verifyClient })(AgentGateway);
  return AgentGateway;
}
