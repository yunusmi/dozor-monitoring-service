// Parameters of the agent offline sweep. The incident values are the INTERIM answers of Q-94 (open), the same as the API gateway uses
// (apps/api/src/modules/agents/params.ts INTERIM_AGENT_PARAMS): the two must stay equal until the owner answers, because the API and
// this sweep judge the same agents. Changing one is a product decision, not a refactor.
import { AGENT_LOST_AFTER_S } from '@dozor/contracts/agent-protocol';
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
   * the connection judges at lostAfterMs after its last frame, but it writes last_seen_at at most every 10 s (apps/api session.ts
   * SEEN_EVERY_MS), so the stored value of a live agent may lag its last frame by up to about 10 s. The grace has to cover that lag and
   * still leave the judgement to a live API process: 25 s leaves it about 15 s. The sweep covers a process that died: with the default
   * tick of 5 s (sweep.ts) it judges at most about 60 + 25 + 5 = 90 s after the stored last_seen_at, which is never later than the
   * agent's last frame.
   */
  readonly graceMs: number;
}

export const INTERIM_AGENT_OFFLINE_PARAMS: AgentOfflineParams = Object.freeze({
  severity: 'warning' as const,
  suppressWhen: 'all_services' as const,
  lostAfterMs: AGENT_LOST_AFTER_S * 1000,
  graceMs: 25_000,
});
