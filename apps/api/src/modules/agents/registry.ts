// The connections of agents in this process: one per agent (a new one replaces the old one), and the timers that judge an agent
// offline after its connection ended. Several API processes: each knows its own connections only; the offline judgement reads the
// stored last_seen_at, which the process holding the connection keeps fresh, so a timer of a process the agent left changes nothing.
//
// The registry also keeps the bytes of frames that wait to be handled in ALL sessions of the process (T-070 review 2 m3): one session
// is bounded (session.ts, 8 MiB pause, 16 MiB hard cap), but a thousand agents replaying after an outage are not. Above the global
// high-water mark (pauseBytes) a session stops reading once what it holds reaches the fair share, and reads again when that has
// drained below half of it, or the total is below the low mark (resumeBytes). What a session holds: its own waiting frames and, with a
// broker (T-215), its results handed to the broker and not confirmed yet (session.ts track, MAX_UNCONFIRMED_BYTES); both are reserved
// here, and both count toward its share (T-318). A quiet agent (of any company) holding less than the share is never paused, and a
// paused session always holds queued work or unconfirmed results (the share is above zero), so it drains: a confirm settles within
// the handoff's confirm timeout (handoff.ts, 5 s).
//
// The bound (T-266). The share is FIXED, not divided by the live count: share = max(64 KiB, resumeBytes / maxConnections). A share
// that follows the live count does not bound anything, because a pause stops reading and does not take back what a session holds:
// sessions joining one after another each fill under the share of their time and the sum is resumeBytes x (1 + ln N). With a fixed
// share and at most maxConnections live sessions, the waiting bytes of the process stay below
//
//     pauseBytes + maxConnections x (share + frame) + frame        (frame: at most 512 KiB)
//
// whatever the order of joins and leaves. maxConnectionsForHeap gives one connection per 8 MiB of heap, so share = 512 KiB = one
// frame, and the bound is heap / 8 + heap / 8 + 512 KiB = heap / 4 + 512 KiB: 512 MiB + 512 KiB for a 2 GiB heap (256 connections),
// 1 GiB + 512 KiB for 4 GiB (512 connections).
//
// Unconfirmed results (T-215, T-318) come on top: per connection at most MAX_UNCONFIRMED_BYTES (256 KiB) plus one message (64 KiB),
// and of the whole process the handoff's MAX_IN_FLIGHT_BYTES (16 MiB: it refuses a publish beyond it; a session releases a message
// in the turn after the handoff settled it, a refused one at once, and a timed-out one while the handoff still counts it). So the
// counted bytes stay below
//
//     pauseBytes + maxConnections x (share + frame) + frame + min(16 MiB, maxConnections x 320 KiB)
//
// heap / 4 + 512 KiB + 16 MiB at the heaps above. Counting them toward the share only makes a session pause earlier; the frames of a
// session still stay below share + frame. A frame costs about two to three times its bytes once parsed and lives on the V8
// heap while it is handled, so a quarter of the heap (and 16 MiB of unconfirmed messages) counted is the most the agents may hold;
// the rest is the process's own.
// A connection above the cap is refused before the upgrade (gateway.ts, 503) or, in a race, terminated at start() (session.ts).
// Not in the bound: a closed or replaced session keeps its queued frames counted until its in-flight store call returns, which
// the database bounds (acquire 5 s, then the scope's statement/lock timeouts of 30 s, query_timeout 35 s); the rest of its queue is
// skipped and released at once. Reconnect churn is limited by the address and agent limiters of the upgrade.
//
// And the budget of each agent over time (budget.ts), here and not in the session, so that a reconnect does not reset it.
import { getHeapStatistics } from 'node:v8';
import { AgentBudget } from './budget.ts';
import type { AgentTestOutcome, AgentTestRequest } from './check-test.ts';
import type { AgentPrincipal } from './store.ts';

export const AGENT_REGISTRY = Symbol('dozor.agents.registry');

/** What `check.run_now` came to (commands.ts). */
export type RunNowOutcome =
  /** Sent on the live connection, after a config.sync that contains the check. */
  | 'sent'
  /**
   * No live connection of this agent (of this company) in this process, or it closed meanwhile; or the `signal` of the request aborted
   * (its deadline passed) before it was sent: nobody waits for the answer, nothing was sent.
   */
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
  /** `signal`: aborts at the deadline of a request of another process (T-360); once aborted, nothing more is sent for it. */
  runNow(checkId: string, signal?: AbortSignal): Promise<RunNowOutcome>;
  /**
   * `check.test` of a draft (T-410, check-test.ts): sent on this connection, answered by the `test.result` of its own request id.
   * Waits at most testWaitMs of the request, less when `signal` aborts (then `timeout`). Never rejects.
   */
  test(request: AgentTestRequest, signal?: AbortSignal): Promise<AgentTestOutcome>;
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
  /** Beyond a hard cap of a connection (it did not respect the pause); shutdown. */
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
 * The global marks from the heap limit of the process (v8 heap_size_limit): pause at 1/8 of it, resume at 1/16. The bound on what
 * the agents may hold in all (about a quarter of the heap, counted) is in the header of this file. A 2 GiB heap gives 256 / 128 MiB,
 * a 4 GiB heap 512 / 256 MiB. Half to resume, so a process at the mark does not pause and resume on every frame.
 */
export function limitsForHeap(heapLimit: number = getHeapStatistics().heap_size_limit): RegistryLimits {
  const limit = Number.isFinite(heapLimit) && heapLimit >= 64 * 1024 * 1024 ? heapLimit : FALLBACK_HEAP_LIMIT;
  return { pauseBytes: Math.floor(limit / 8), resumeBytes: Math.floor(limit / 16) };
}

/** One connection per this many bytes of heap: the fair share (low mark / cap) is then one maximum frame of 512 KiB at any heap size. */
const HEAP_BYTES_PER_CONNECTION = 8 * 1024 * 1024;

/** The connections one process holds at most, from its heap limit (256 for a 2 GiB heap, 512 for 4 GiB); the fallback when it cannot be read. */
export function maxConnectionsForHeap(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  const limit = Number.isFinite(heapLimit) && heapLimit >= 64 * 1024 * 1024 ? heapLimit : FALLBACK_HEAP_LIMIT;
  return Math.max(1, Math.floor(limit / HEAP_BYTES_PER_CONNECTION));
}

/** The smallest fair share: a few results of the agent, so a busy agent is never paused for every frame. */
export const MIN_FAIR_SHARE_BYTES = 64 * 1024;

/**
 * Refusals because the process is full are logged as one count per this interval. The count is written when a refusal comes after the
 * interval, so the refusals of the last burst are not logged until the next one (accepted: the log only shows that refusals happen).
 */
const REFUSAL_LOG_EVERY_MS = 60_000;

/** Budgets kept for agents without a live connection at most; beyond it the full ones (nothing to remember) are forgotten. */
const MAX_IDLE_BUDGETS = 10_000;

export class AgentRegistry {
  private readonly live = new Map<string, LiveConnection>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;
  private waitingBytes = 0;
  private overloadedNow = false;
  private refusals = 0;
  private lastRefusalLog = Number.NEGATIVE_INFINITY;
  private readonly budgets = new Map<string, AgentBudget>();
  /** When this process last stored a discover.result list of each agent (T-252), for the minimum interval between writes. */
  private readonly discoveryWrites = new Map<string, number>();

  constructor(
    readonly limits: RegistryLimits = limitsForHeap(),
    readonly maxConnections: number = maxConnectionsForHeap(),
  ) {
    if (!(Number.isInteger(maxConnections) && maxConnections > 0)) throw new RangeError('registry: maxConnections is a positive integer');
    if (!(Number.isFinite(limits.pauseBytes) && Number.isFinite(limits.resumeBytes) && limits.resumeBytes > 0 && limits.resumeBytes < limits.pauseBytes)) {
      throw new RangeError('registry limits: 0 < resumeBytes < pauseBytes');
    }
  }

  /** Whether the process has no room for a connection of this agent (an agent that has one here replaces it, and does not count twice). */
  full(agentId: string): boolean {
    return this.live.size >= this.maxConnections && !this.live.has(agentId);
  }

  /** One refusal because the process is full; the count to log once per REFUSAL_LOG_EVERY_MS (as a total of the interval), else null. */
  noteRefused(now: number): number | null {
    this.refusals += 1;
    if (now - this.lastRefusalLog < REFUSAL_LOG_EVERY_MS) return null;
    this.lastRefusalLog = now;
    const count = this.refusals;
    this.refusals = 0;
    return count;
  }

  /**
   * Registers the connection of an agent; an older one of the same agent is closed. False when the process is full (`full`): the
   * caller ends the connection.
   */
  add(agentId: string, connection: LiveConnection): boolean {
    if (this.full(agentId)) return false;
    const old = this.live.get(agentId);
    this.live.set(agentId, connection);
    if (old !== undefined && old !== connection) old.close(AGENT_CLOSE.replaced, 'replaced');
    return true;
  }

  remove(agentId: string, connection: LiveConnection): void {
    if (this.live.get(agentId) === connection) this.live.delete(agentId);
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

  /**
   * Whether a discover.result list of the agent may be written now: none was stored by this process within `minIntervalMs` (T-252 review,
   * kept here like the budget, so a reconnect does not reset it). Per process: an agent that moves to another process may write there once.
   */
  discoveryDue(agentId: string, now: number, minIntervalMs: number): boolean {
    const last = this.discoveryWrites.get(agentId);
    return last === undefined || !(now - last < minIntervalMs);
  }

  /** A list of the agent was stored at `now`. Entries older than `minIntervalMs` are forgotten once there are many. */
  noteDiscovery(agentId: string, now: number, minIntervalMs: number): void {
    if (this.discoveryWrites.size >= this.live.size + MAX_IDLE_BUDGETS) {
      for (const [id, at] of this.discoveryWrites) if (!(now - at < minIntervalMs)) this.discoveryWrites.delete(id);
    }
    this.discoveryWrites.set(agentId, now);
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

  /** Above the mark, a session pauses at this many waiting bytes: the low mark shared among the connections the process may hold, at least 64 KiB. */
  get fairShare(): number {
    return Math.max(MIN_FAIR_SHARE_BYTES, Math.floor(this.limits.resumeBytes / this.maxConnections));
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
