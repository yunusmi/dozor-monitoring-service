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
   * Technical: the sweep judges only agents silent for lostAfterMs + graceMs. The API process that holds the connection judges at
   * lostAfterMs; the grace leaves that judgement to it while it is alive, and the sweep covers a process that died. With the default
   * tick of 10 s an agent held by a crashed API process is judged at most about 60 + 15 + 10 s after its last frame.
   */
  readonly graceMs: number;
}

export const INTERIM_AGENT_OFFLINE_PARAMS: AgentOfflineParams = Object.freeze({
  severity: 'warning' as const,
  suppressWhen: 'all_services' as const,
  lostAfterMs: AGENT_LOST_AFTER_S * 1000,
  graceMs: 15_000,
});
