// The budget of one agent over time (T-218 review 1): two token buckets, frames and bytes, refilled at 25,000 frames and 64 MiB per
// 60 s, with a burst of 10 s of that rate. They are kept per AGENT in the registry, not per connection, so a reconnect does not
// start with a fresh budget.
//
// A frame always takes its tokens. A bucket below zero means the agent is ahead of its rate: the socket is paused for the time the
// buckets need to be back at zero, at least MIN_PAUSE_MS (no pause and resume for every chunk at the rate), never longer than
// MAX_PAUSE_MS. The agent ends a connection whose ping waited for its pong more than
// its pongTimeoutMs (apps/agent connection.ts DEFAULT_TIMINGS, 30 s), and a paused socket reads no ping, so every pause must be far
// shorter than that, with room for the store to handle what was read before the ping.
//
// Only a debt of a whole burst (a peer that does not stop while it is paused; ws hands over at most what it had read, one read of the
// socket) is answered with 1013.

/**
 * The agent's pong timeout: apps/agent/src/connection/connection.ts DEFAULT_TIMINGS.pongTimeoutMs. Duplicated here (the API cannot
 * depend on the agent package); budget.test.ts ties MAX_PAUSE_MS to it. Change both together.
 */
export const AGENT_PONG_TIMEOUT_MS = 30_000;
/** The agent's window of results in flight before it waits for a pong: apps/agent connection.ts WINDOW_COUNT, WINDOW_BYTES. */
export const AGENT_WINDOW_COUNT = 500;
export const AGENT_WINDOW_BYTES = 4 * 1024 * 1024;

/** Frames per minute: 20,000 results of the largest agent, its pings (one per 100 results) and heartbeats, with 20 % room. */
export const FRAMES_PER_MINUTE = 25_000;
/** Bytes per minute: the 20,000 results at 3 KiB on average, with room. */
export const BYTES_PER_MINUTE = 64 * 1024 * 1024;
/** The burst: the buckets hold this much time of their rate. */
export const BURST_MS = 10_000;
/** The longest pause for the budget: a third of the agent's pong timeout. */
export const MAX_PAUSE_MS = 10_000;
/** The shortest: at the rate an agent would otherwise read one chunk and pause again every few ms; 250 ms is about 100 frames. */
export const MIN_PAUSE_MS = 250;

const FRAME_RATE = FRAMES_PER_MINUTE / 60_000;
const BYTE_RATE = BYTES_PER_MINUTE / 60_000;
export const FRAME_BURST = FRAME_RATE * BURST_MS;
export const BYTE_BURST = BYTE_RATE * BURST_MS;

/** What one frame comes to: 0 read on; > 0 pause for that many ms; 'hard' close with 1013. */
export type BudgetVerdict = number | 'hard';

export class AgentBudget {
  private frames = FRAME_BURST;
  private bytes = BYTE_BURST;
  private at: number;

  constructor(now: number) {
    this.at = Number.isFinite(now) ? now : 0;
  }

  private refill(now: number): void {
    // A clock that went back (or is not a number) refills nothing: never more budget than the time gives.
    const elapsed = now - this.at;
    if (!(elapsed > 0)) return;
    this.frames = Math.min(FRAME_BURST, this.frames + elapsed * FRAME_RATE);
    this.bytes = Math.min(BYTE_BURST, this.bytes + elapsed * BYTE_RATE);
    this.at = now;
  }

  /** Takes one frame of `size` bytes at `now`. */
  take(size: number, now: number): BudgetVerdict {
    this.refill(now);
    this.frames -= 1;
    this.bytes -= Number.isFinite(size) && size > 0 ? size : 0;
    if (this.frames < -FRAME_BURST || this.bytes < -BYTE_BURST) return 'hard';
    const behind = Math.max(-this.frames / FRAME_RATE, -this.bytes / BYTE_RATE, 0);
    return behind > 0 ? Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, Math.ceil(behind))) : 0;
  }

  /** Both buckets full at `now`: forgetting this budget changes nothing. */
  full(now: number): boolean {
    this.refill(now);
    return this.frames >= FRAME_BURST && this.bytes >= BYTE_BURST;
  }
}
