// Parameters of the agent offline sweep. The incident values are the INTERIM answers of Q-94 (open), defined once in core
// (packages/core/src/agents INTERIM_AGENT_PARAMS) and shared with the API gateway, because the API and this sweep judge the same
// agents. Changing one is a product decision, not a refactor.
import { AGENT_LOST_AFTER_S } from '@dozor/contracts/agent-protocol';
import { INTERIM_AGENT_PARAMS } from '@dozor/core/agents';
import type { Severity, SuppressWhen } from '@dozor/core/incidents';

export interface AgentOfflineParams {
  /** Q-94 (open, interim 'warning'): severity of the "agent unavailable" incident. */
  readonly severity: Severity;
  /** The services of the agent are matched against maintenance windows like those of the engine (same value as the API). */
  readonly suppressWhen: SuppressWhen;
  /** Silent this long (no frame at all): the agent is unavailable (contract AGENT_LOST_AFTER_S, BUSINESS_LOGIC 3). */
  readonly lostAfterMs: number;
  /**
   * Technical: the sweep judges only agents whose STORED last_seen_at is older than lostAfterMs + graceMs. The API process that holds
   * the connection judges at lostAfterMs after its last frame, but the stored last_seen_at is the database time of the API's write,
   * which may lead or lag the agent's last frame (T-246): the API writes it at most every 10 s (apps/api session.ts SEEN_EVERY_MS), and since T-218 it may also pause the agent's socket for up
   * to 10 s (apps/api budget.ts MAX_PAUSE_MS), during which no frame is read at all. So the stored value may be up to about 20 s
   * behind the agent's last frame (or a little ahead of it, by the delay of the write). The grace has to cover that lag and still leave the judgement to a live API process: 35 s leaves it
   * about 15 s. The sweep covers a process that died: with the default tick of 5 s (sweep.ts) it judges at most about
   * 60 + 35 + 5 = 100 s after the stored last_seen_at, which is never later than the agent's last frame.
   */
  readonly graceMs: number;
}

export const INTERIM_AGENT_OFFLINE_PARAMS: AgentOfflineParams = Object.freeze({
  severity: INTERIM_AGENT_PARAMS.severity,
  suppressWhen: INTERIM_AGENT_PARAMS.suppressWhen,
  lostAfterMs: AGENT_LOST_AFTER_S * 1000,
  graceMs: 35_000,
});
