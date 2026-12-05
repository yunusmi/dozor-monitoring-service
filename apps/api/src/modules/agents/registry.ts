// The connections of agents in this process: one per agent (a new one replaces the old one), and the timers that judge an agent
// offline after its connection ended. Several API processes: each knows its own connections only; the offline judgement reads the
// stored last_seen_at, which the process holding the connection keeps fresh, so a timer of a process the agent left changes nothing.
//
// The registry also keeps the bytes of frames that wait to be handled in ALL sessions of the process (T-070 review 2 m3): one session
// is bounded (session.ts, 8 MiB pause, 16 MiB hard cap), but a thousand agents replaying after an outage are not. Above the global
// high-water mark a session stops reading once its own waiting frames reach the fair share (fairShare: the low mark divided among the
// live sessions, at least 64 KiB) and reads again when its own queue has drained below half of it, or the total is below the low
// mark. A session that joins or leaves while overloaded changes the share, so every live session is judged again at once (add,
// remove, disconnect): those holding at least the new share pause, those below half of it read. A quiet agent (of any company)
// holding less than the share is never paused, and a paused session always has queued work (its share is above zero), so it drains.
//
// The real bound (T-266). A pause stops reading, it does not take back what a session holds: a session that filled up under a larger
// share keeps its bytes while the share shrinks around it. Per live count k the share is max(64 KiB, resumeBytes / k), and sessions
// that joined one after another each fill under the share of their time, so the waiting bytes of the process stay below
//
//     pauseBytes + sum over k = 1..N of max(64 KiB, resumeBytes / k) + (N + 1) x frame
//
// N live sessions, frame at most 512 KiB (the frame that reaches the share, and the one that crossed the mark). The sum is about
// resumeBytes x (1 + ln N) for sessions joining one by one, and at most 2 x resumeBytes when they join in a batch (300 agents fill to
// resumeBytes / 300 each, 700 more join: resumeBytes + 700 x resumeBytes / 1000), so pauseBytes + 2 x resumeBytes + N x frame is the
// usual worst case. Without a cap on N the frame term is not bounded: maxConnections (a connection above it is refused with 1013,
// maxConnectionsForHeap: one 2 MiB per heap, so N x frame stays within a quarter of the heap) bounds it.
//
// And the budget of each agent over time (budget.ts), here and not in the session, so that a reconnect does not reset it.
import { getHeapStatistics } from 'node:v8';
import { AgentBudget } from './budget.ts';
import type { AgentPrincipal } from './store.ts';

export const AGENT_REGISTRY = Symbol('dozor.agents.registry');

/** What `check.run_now` came to (commands.ts). */
export type RunNowOutcome =
  /** Sent on the live connection, after a config.sync that contains the check. */
  | 'sent'
  /** No live connection of this agent (of this company) in this process, or it closed meanwhile. */
  | 'not_connected'
  /** Not a check of this agent as its config.sync has it (other agent, other company, disabled, archived, malformed id). */
  | 'not_assigned'
  /** The config.sync of the agent is above what the agent accepts, so it has not got the current one: nothing is asked of it. */
  | 'sync_too_large'
  /** The connection has as many messages waiting as it may: try later. */
  | 'busy';

export interface LiveConnection {
  readonly agent: AgentPrincipal;
  close(code: number, reason: string): void;
  /** The global backlog crossed a mark: the connection pauses or resumes its reading. */
  pressureChanged(): void;
  runNow(checkId: string): Promise<RunNowOutcome>;
}

/** Close codes of the gateway towards an agent. */
export const AGENT_CLOSE = Object.freeze({
  /** The agent was removed (its token is gone): the agent backs off like for a refused token. */
  removed: 4401,
  /** Another connection of the same agent took over. */
  replaced: 4409,
  /** A message that does not pass the protocol. */
  policy: 1008,
  /** The server could not store a result: the agent sends what was not acknowledged again after reconnecting. */
  serverError: 1011,
  /** Beyond a hard cap of a connection (it did not respect the pause), or the process holds as many connections as it may: try again later. */
  tryLater: 1013,
  goingAway: 1001,
});

export interface RegistryLimits {
  readonly pauseBytes: number;
  readonly resumeBytes: number;
}

/** Used when the heap limit cannot be read: the marks of a 2 GiB heap. */
const FALLBACK_HEAP_LIMIT = 2 * 1024 * 1024 * 1024;

/**
 * The global marks from the heap limit of the process (v8 heap_size_limit): pause at 1/8 of it, resume at 1/16. Waiting frames are
 * Buffers outside the heap, but each costs about two to three times its bytes once parsed, so the agents' messages stay below about
 * 3/8 of the heap. A 2 GiB heap gives 256 / 128 MiB, a 4 GiB heap 512 / 256 MiB. Half to resume, so a process at the mark does not
 * pause and resume on every frame.
 */
export function limitsForHeap(heapLimit: number = getHeapStatistics().heap_size_limit): RegistryLimits {
  const limit = Number.isFinite(heapLimit) && heapLimit >= 64 * 1024 * 1024 ? heapLimit : FALLBACK_HEAP_LIMIT;
  return { pauseBytes: Math.floor(limit / 8), resumeBytes: Math.floor(limit / 16) };
}

/** One connection per this many bytes of heap: with frames of at most 512 KiB the waiting frames of all of them stay within a quarter of it. */
const HEAP_BYTES_PER_CONNECTION = 2 * 1024 * 1024;

/** The connections one process holds at most, from its heap limit (1,024 for a 2 GiB heap, 2,048 for 4 GiB); the fallback when it cannot be read. */
export function maxConnectionsForHeap(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  const limit = Number.isFinite(heapLimit) && heapLimit >= 64 * 1024 * 1024 ? heapLimit : FALLBACK_HEAP_LIMIT;
  return Math.floor(limit / HEAP_BYTES_PER_CONNECTION);
}

/** The smallest fair share: a few results of the agent, so a busy agent is never paused for every frame. */
export const MIN_FAIR_SHARE_BYTES = 64 * 1024;

/** Budgets kept for agents without a live connection at most; beyond it the full ones (nothing to remember) are forgotten. */
const MAX_IDLE_BUDGETS = 10_000;

export class AgentRegistry {
  private readonly live = new Map<string, LiveConnection>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;
  private waitingBytes = 0;
  private overloadedNow = false;
  private readonly budgets = new Map<string, AgentBudget>();

  constructor(
    readonly limits: RegistryLimits = limitsForHeap(),
    readonly maxConnections: number = maxConnectionsForHeap(),
  ) {
    if (!(Number.isInteger(maxConnections) && maxConnections > 0)) throw new RangeError('registry: maxConnections is a positive integer');
    if (!(Number.isFinite(limits.pauseBytes) && Number.isFinite(limits.resumeBytes) && limits.resumeBytes > 0 && limits.resumeBytes < limits.pauseBytes)) {
      throw new RangeError('registry limits: 0 < resumeBytes < pauseBytes');
    }
  }

  /**
   * Registers the connection of an agent; an older one of the same agent is closed (it does not count twice). False when the process
   * holds as many connections as it may and this agent has none: the caller closes with 1013 (try again later).
   */
  add(agentId: string, connection: LiveConnection): boolean {
    const old = this.live.get(agentId);
    if (old === undefined && this.live.size >= this.maxConnections) return false;
    this.live.set(agentId, connection);
    if (old !== undefined && old !== connection) old.close(AGENT_CLOSE.replaced, 'replaced');
    this.sharesChanged();
    return true;
  }

  remove(agentId: string, connection: LiveConnection): void {
    if (this.live.get(agentId) !== connection) return;
    this.live.delete(agentId);
    this.sharesChanged();
  }

  /** The fair share depends on the live count: while overloaded every session is judged again against the new one. */
  private sharesChanged(): void {
    if (this.overloadedNow) for (const connection of [...this.live.values()]) connection.pressureChanged();
  }

  /** The budget of the agent over time, the same across its connections. */
  budgetOf(agentId: string, now: number): AgentBudget {
    const known = this.budgets.get(agentId);
    if (known !== undefined) return known;
    if (this.budgets.size >= this.live.size + MAX_IDLE_BUDGETS) {
      for (const [id, budget] of this.budgets) if (!this.live.has(id) && budget.full(now)) this.budgets.delete(id);
    }
    const budget = new AgentBudget(now);
    this.budgets.set(agentId, budget);
    return budget;
  }

  has(agentId: string): boolean {
    return this.live.has(agentId);
  }

  /** The live connection of the agent in this process. */
  get(agentId: string): LiveConnection | undefined {
    return this.live.get(agentId);
  }

  get size(): number {
    return this.live.size;
  }

  /** Every session of the process must stop reading (the global backlog is above the mark and not yet below the low mark). */
  get overloaded(): boolean {
    return this.overloadedNow;
  }

  /** Above the mark, a session pauses at this many waiting bytes: the low mark shared among the live sessions, at least 64 KiB. */
  get fairShare(): number {
    return Math.max(MIN_FAIR_SHARE_BYTES, Math.floor(this.limits.resumeBytes / Math.max(1, this.live.size)));
  }

  /** Bytes of frames waiting in all sessions of the process (tests, metrics). */
  get backlogBytes(): number {
    return this.waitingBytes;
  }

  /** A session queued a frame of `bytes`. */
  reserve(bytes: number): void {
    this.waitingBytes += bytes;
    if (!this.overloadedNow && this.waitingBytes > this.limits.pauseBytes) this.pressure(true);
  }

  /** A queued frame of `bytes` was handled (or dropped). */
  release(bytes: number): void {
    this.waitingBytes = Math.max(0, this.waitingBytes - bytes);
    if (this.overloadedNow && this.waitingBytes < this.limits.resumeBytes) this.pressure(false);
  }

  private pressure(overloaded: boolean): void {
    this.overloadedNow = overloaded;
    for (const connection of [...this.live.values()]) connection.pressureChanged();
  }

  /** Closes the live connection of the agent, if this process has one. */
  disconnect(agentId: string, reason: 'removed'): void {
    const connection = this.live.get(agentId);
    if (connection === undefined) return;
    this.live.delete(agentId);
    connection.close(AGENT_CLOSE[reason], reason);
    this.sharesChanged();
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
