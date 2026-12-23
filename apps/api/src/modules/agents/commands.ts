// Commands of the server to a connected agent, for other modules (exported by the agents module as AGENT_COMMANDS).
//
// `check.run_now` (API.md agent protocol), for POST /checks/{id}/run (T-253, checks module): through the live connection of the agent
// in THIS process when it has one, else (with a broker) through the command relay (command-relay.ts) to the API process that holds it.
// Either way the holder runs it (`runLocal`): only when the company of the connection is the company asked for, only for a check in
// the agent's config.sync (session.ts runNow), and at most once per RUN_NOW_COOLDOWN_MS per agent and check. All requests of one agent
// meet at its holder, so the cooldown holds across API processes (a reconnect to another process starts a fresh one there).
//
// `check.test` (T-410, check-test.ts), for POST /checks/test through an agent: the same way to the holder, with the company check of
// the holder; no cooldown (the endpoint bounds tests per caller, company and process, the connection per agent: MAX_TESTS_WAITING).
import type { AgentTestOutcome, AgentTestRequest } from './check-test.ts';
import type { CommandFanout, TestAskOutcome } from './command-relay.ts';
import type { AgentRegistry, RunNowOutcome } from './registry.ts';

/** What a test through an agent came to (AgentCommands.test): an outcome of a connection here, or of asking the others. */
export type TestCommandOutcome = TestAskOutcome;

export const AGENT_COMMANDS = Symbol('dozor.agents.commands');

/**
 * What a run_now request came to. Beside the outcomes of a connection (registry.ts RunNowOutcome):
 * `rate_limited`: the check was sent to this agent less than RUN_NOW_COOLDOWN_MS ago;
 * `unreachable`: the agent is not connected here and the other API processes could not be asked (no broker connection now), or the
 * holder failed to build the agent's config.sync. Try again later.
 */
export type CommandOutcome = RunNowOutcome | 'rate_limited' | 'unreachable';

/** One `check.run_now` per agent and check at most this often (INTERIM, T-253): the agent and the target are not flooded. */
export const RUN_NOW_COOLDOWN_MS = 10_000;
/** Cooldown entries kept at most; the oldest go first (a forgotten one only allows one more run). */
export const MAX_COOLDOWN_ENTRIES = 10_000;

export interface AgentCommandsOptions {
  /** The relay to the other API processes; none (no broker): only connections of this process are asked. */
  readonly relay?: CommandFanout | null;
  /** Monotonic ms for the cooldown; default performance.now (a wall clock set forward or back neither ends nor stretches it). */
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

export class AgentCommands {
  readonly #relay: CommandFanout | null;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  /** `agent check` -> when its run_now was sent (or reserved), in the order of those times: the oldest are at the front. */
  readonly #lastSent = new Map<string, number>();

  constructor(
    private readonly registry: AgentRegistry,
    options: AgentCommandsOptions = {},
  ) {
    this.#relay = options.relay ?? null;
    this.#now = options.now ?? (() => performance.now());
    this.#cooldownMs = options.cooldownMs ?? RUN_NOW_COOLDOWN_MS;
    if (!Number.isSafeInteger(this.#cooldownMs) || this.#cooldownMs < 0) throw new RangeError('the run_now cooldown is a non-negative integer of ms');
    this.#relay?.serve(async (request, signal) => {
      const outcome = await this.runLocal(request.orgId, request.agentId, request.checkId, signal);
      // `unreachable` never comes from a local run; the type says so here.
      return outcome === 'unreachable' ? 'not_connected' : outcome;
    });
    this.#relay?.serveTest((request, signal) => this.testLocal(request.orgId, request.agentId, request.test, signal));
  }

  /** The relay starts with the application (in the background, it never blocks the start). */
  onModuleInit(): void {
    this.#relay?.start();
  }

  /** Stopped after the HTTP server closed, like the realtime relay. */
  async onApplicationShutdown(): Promise<void> {
    await this.#relay?.stop();
  }

  /**
   * Asks agent `agentId` of company `orgId` to run check `checkId` once now: on its connection in this process, else through the relay.
   * Rejects only when the store of THIS process fails (the request fails, the connection stays).
   */
  async runNow(orgId: string, agentId: string, checkId: string): Promise<CommandOutcome> {
    const org = orgId.toLowerCase();
    const agent = agentId.toLowerCase();
    const check = checkId.toLowerCase();
    const local = await this.runLocal(org, agent, check);
    if (local !== 'not_connected' || this.#relay === null) return local;
    const remote = await this.#relay.ask({ orgId: org, agentId: agent, checkId: check });
    return remote === 'failed' ? 'unreachable' : remote;
  }

  /**
   * The holder side: only a live connection of this process, of the same company. Used for requests of other processes too, with
   * `signal` aborted at the deadline of the request (T-360). The relay drops a request that arrives past its deadline before calling
   * this, so the stall that matters is inside the connection (its queue, the config.sync build from the store): the signal goes to
   * `connection.runNow`, which checks it when the turn of the request comes and right before sending, and answers `not_connected`
   * without sending; the cooldown reserved here is then given back like for any run that was not sent. Only a run_now actually sent
   * keeps the cooldown, also when it was sent a moment before the deadline and the asker heard nothing.
   */
  async runLocal(orgId: string, agentId: string, checkId: string, signal?: AbortSignal): Promise<CommandOutcome> {
    if (signal?.aborted === true) return 'not_connected';
    const agent = agentId.toLowerCase();
    const check = checkId.toLowerCase();
    const connection = this.registry.get(agent);
    // A connection of another company's agent is never asked (agent ids are unique, this is the second wall).
    if (connection === undefined || connection.agent.orgId !== orgId.toLowerCase()) return 'not_connected';
    const key = `${agent} ${check}`;
    const now = this.#now();
    const last = this.#lastSent.get(key);
    if (last !== undefined && now - last < this.#cooldownMs) return 'rate_limited';
    // Reserved before the first await: two requests at once cannot both pass. Given back when nothing was sent.
    this.#reserve(key, now);
    let outcome: RunNowOutcome;
    try {
      outcome = await connection.runNow(check, signal);
    } catch (error) {
      this.#release(key, now);
      throw error;
    }
    if (outcome !== 'sent') this.#release(key, now);
    return outcome;
  }

  /**
   * A test of a draft on agent `agentId` of company `orgId` (T-410, check-test.ts): on its connection in this process, else through
   * the relay. `unreachable`: not connected here and no broker to ask; `no_reply`: nobody answered within the wait (the agent is
   * connected nowhere, or its holder or the agent did not answer in time). Never rejects.
   */
  async test(orgId: string, agentId: string, request: AgentTestRequest, signal?: AbortSignal): Promise<TestCommandOutcome> {
    const org = orgId.toLowerCase();
    const agent = agentId.toLowerCase();
    const local = await this.testLocal(org, agent, request, signal);
    if (local.outcome === 'answer') return local;
    if (local.outcome !== 'not_connected') return { outcome: local.outcome };
    if (this.#relay === null) return { outcome: 'unreachable' };
    if (signal?.aborted === true) return { outcome: 'timeout' };
    return this.#relay.askTest({ orgId: org, agentId: agent, test: request });
  }

  /** The holder side of a test: only a live connection of this process, of the same company (the second wall, as runLocal). */
  async testLocal(orgId: string, agentId: string, request: AgentTestRequest, signal?: AbortSignal): Promise<AgentTestOutcome> {
    if (signal?.aborted === true) return { outcome: 'not_connected' };
    const connection = this.registry.get(agentId.toLowerCase());
    if (connection === undefined || connection.agent.orgId !== orgId.toLowerCase()) return { outcome: 'not_connected' };
    return connection.test(request, signal);
  }

  #reserve(key: string, now: number): void {
    this.#lastSent.delete(key);
    for (const [first, at] of this.#lastSent) {
      if (now - at < this.#cooldownMs && this.#lastSent.size < MAX_COOLDOWN_ENTRIES) break;
      this.#lastSent.delete(first);
    }
    this.#lastSent.set(key, now);
  }

  #release(key: string, at: number): void {
    if (this.#lastSent.get(key) === at) this.#lastSent.delete(key);
  }

  /** Cooldown entries kept (tests). */
  get cooldowns(): number {
    return this.#lastSent.size;
  }
}
