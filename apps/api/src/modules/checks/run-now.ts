// POST /checks/{id}/run (T-253): a stored check runs once now on the agents it runs from ("Проверить сейчас"). The spec has the button
// and the agent message `check.run_now`, nothing more; what is decided here (T-253 report):
//   - only agent locations are asked. A cloud location is not run on demand (the cloud runs on the worker's grid); a check without an
//     agent location (cloud only, heartbeat) is 409 `invalid_state` and nothing is sent;
//   - who may change the check may run it now (`checks.manage` on the stored check, both sides); people only, no API token;
//   - in the steps of app/probe-steps.ts: step 1 (transaction) checks the rights, counts the rate limits and writes the audit entry;
//     after its COMMIT step 2 asks the agents (AGENT_COMMANDS: this process, else the process holding the connection through the
//     relay, up to its reply timeout) with no transaction or connection held; step 3 answers.
// Limits (INTERIM, Q-72 style: in the memory of ONE process, so N processes allow N times the windows): RUN_NOW_LIMITS per caller and
// per company, RUN_NOW_CAPS at once; and the cooldown of AgentCommands per agent and check, kept by the process holding the agent's
// connection, so it holds across processes.
import { ApiError, type ProbeCaps } from '../../app/index.ts';
import { type RateLimit, RateLimiter } from '../../app/rate-limit.ts';
import type { CommandOutcome } from '../agents/commands.ts';

export interface RunNowLimits {
  /** Requests of one person (in any company) per window. */
  readonly perCaller: RateLimit;
  /** Requests of the people of one company per window. */
  readonly perCompany: RateLimit;
}

/** INTERIM (T-253, owner to confirm): 10 per person and 60 per company per minute. */
export const RUN_NOW_LIMITS: RunNowLimits = Object.freeze({
  perCaller: Object.freeze({ limit: 10, windowMs: 60_000 }),
  perCompany: Object.freeze({ limit: 60, windowMs: 60_000 }),
});

/** Above the relay's reply timeout (5 s) with room for the local config.sync build. */
export const RUN_NOW_STEP_MS = 8_000;

/**
 * Requests asking agents at once in this process (step 2). INTERIM (T-253): one per person, four per company, twenty per process.
 * A refusal is 429 with Retry-After at once, never a queue.
 */
export const RUN_NOW_CAPS: ProbeCaps = Object.freeze({ name: 'checks.runNow', perProcess: 20, perCompany: 4, perCaller: 1, timeoutMs: RUN_NOW_STEP_MS });

/** Seconds a caller refused because an agent was busy or the check was just sent is told to wait (the cooldown of AgentCommands). */
export const RUN_NOW_RETRY_S = 10;

/** Injection token of the rate limits of the checks module. */
export const RUN_NOW_GATE = Symbol('dozor.checks.run-now-gate');

export class RunNowGate {
  readonly #callers: RateLimiter;
  readonly #companies: RateLimiter;

  constructor(limits: RunNowLimits = RUN_NOW_LIMITS) {
    this.#callers = new RateLimiter(limits.perCaller);
    this.#companies = new RateLimiter(limits.perCompany);
  }

  /** Counts one request of `caller` in `orgId`; 429 with Retry-After when a window is full (the caller's first: it says less). */
  check(caller: string, orgId: string, now: number): void {
    this.#callers.check(caller, now);
    this.#companies.check(orgId, now);
  }
}

export interface AgentRun {
  readonly agent_id: string;
  readonly outcome: CommandOutcome;
}

/**
 * The answer of step 3: 202 with every agent's outcome when at least one got it. Otherwise an error by why: an agent that could not be
 * asked (`unreachable`) is 503 (try again); one that was busy or rate limited is 429 with Retry-After; else 409 `invalid_state` with
 * the reason of the first agent (not connected, does not run the check, config too large).
 */
export function runNowAnswer(runs: readonly AgentRun[]): { runs: AgentRun[] } {
  if (runs.some((run) => run.outcome === 'sent')) return { runs: [...runs] };
  if (runs.some((run) => run.outcome === 'unreachable')) throw new ApiError('unavailable', 'the agent could not be asked now, try again');
  if (runs.some((run) => run.outcome === 'busy' || run.outcome === 'rate_limited')) {
    throw new ApiError('rate_limited', 'the check was run a moment ago or the agent is busy, try again later', { headers: { 'retry-after': String(RUN_NOW_RETRY_S) } });
  }
  const first = runs[0]?.outcome;
  switch (first) {
    case 'not_assigned':
      throw new ApiError('invalid_state', 'the agent does not run this check (disabled, archived, or not in its environments)');
    case 'sync_too_large':
      throw new ApiError('invalid_state', 'the configuration of the agent is too large to be sent');
    default:
      throw new ApiError('invalid_state', 'the agent is not connected');
  }
}

/** The answer when step 2 did not end within RUN_NOW_STEP_MS (the store of this process was too slow): nothing is known. */
export function runNowTimedOut(): never {
  throw new ApiError('unavailable', 'the agent did not answer in time, try again');
}
