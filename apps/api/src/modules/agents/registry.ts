// The connections of agents in this process: one per agent (a new one replaces the old one), and the timers that judge an agent
// offline after its connection ended. Several API processes: each knows its own connections only; the offline judgement reads the
// stored last_seen_at, which the process holding the connection keeps fresh, so a timer of a process the agent left changes nothing.
export const AGENT_REGISTRY = Symbol('dozor.agents.registry');

export interface LiveConnection {
  close(code: number, reason: string): void;
}

/** Close codes of the gateway towards an agent. */
export const AGENT_CLOSE = Object.freeze({
  /** The agent was removed (its token is gone): the agent backs off like for a refused token. */
  removed: 4401,
  /** Another connection of the same agent took over. */
  replaced: 4409,
  /** A message that does not pass the protocol, or too many messages. */
  policy: 1008,
  /** The server could not store a result: the agent sends what was not acknowledged again after reconnecting. */
  serverError: 1011,
  /** Too much waiting to be handled; shutdown. */
  tryLater: 1013,
  goingAway: 1001,
});

export class AgentRegistry {
  private readonly live = new Map<string, LiveConnection>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;

  /** Registers the connection of an agent; an older one of the same agent is closed. */
  add(agentId: string, connection: LiveConnection): void {
    const old = this.live.get(agentId);
    this.live.set(agentId, connection);
    if (old !== undefined && old !== connection) old.close(AGENT_CLOSE.replaced, 'replaced');
  }

  remove(agentId: string, connection: LiveConnection): void {
    if (this.live.get(agentId) === connection) this.live.delete(agentId);
  }

  has(agentId: string): boolean {
    return this.live.has(agentId);
  }

  get size(): number {
    return this.live.size;
  }

  /** Closes the live connection of the agent, if this process has one. */
  disconnect(agentId: string, reason: 'removed'): void {
    const connection = this.live.get(agentId);
    if (connection === undefined) return;
    this.live.delete(agentId);
    connection.close(AGENT_CLOSE[reason], reason);
  }

  /** Runs `check` after `delayMs` (an offline judgement); not kept past stop(). */
  later(delayMs: number, check: () => Promise<void>): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void check();
    }, Math.max(0, delayMs));
    timer.unref();
    this.timers.add(timer);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const [agentId, connection] of [...this.live]) {
      this.live.delete(agentId);
      connection.close(AGENT_CLOSE.goingAway, 'shutdown');
    }
  }
}
