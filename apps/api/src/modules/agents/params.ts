// Parameters of the agent gateway. Values marked OPEN are product questions without an answer: they are INTERIM, kept in this one
// place (as apps/worker/src/incidents/params.ts does for the engine), and named in the report of T-070. Changing one is a product
// decision, not a refactor.
import { INTERIM_AGENT_PARAMS as SHARED } from '@dozor/core/agents';
import type { AckOnResolve, SuppressWhen, Severity } from '@dozor/core/incidents';
import { AGENT_LOST_AFTER_S } from '@dozor/contracts/agent-protocol';

export interface AgentParams {
  /** OPEN: severity of the "agent unavailable" incident (BUSINESS_LOGIC 3 does not say). */
  readonly offlineSeverity: Severity;
  /** The services of the agent are matched against maintenance windows like those of the engine. */
  readonly suppressWhen: SuppressWhen;
  /** Q-31 (open, same value as the engine): no recovery message for an incident opened under the maintenance label. */
  readonly recoveryForMaintenance: boolean;
  /** Same value as the engine: MTTA of an incident resolved straight from "triggered" stays empty. */
  readonly ackOnResolve: AckOnResolve;
  /**
   * OPEN (T-071 review C): whether the server sends `secrets.deliver` (the values of the secrets of this agent's checks). The contract
   * marks the message as not decided (SECRET_DELIVERY_DECIDED = false) and the agent refuses it, so until the owner decides, 'off':
   * every agent check that references a secret ends `secret_missing` (no_data, never paging). Not implemented beyond this switch.
   */
  readonly secretDelivery: 'off';
  /** Silent this long (no frame at all): the connection is dropped and the agent is judged offline (contract AGENT_LOST_AFTER_S). */
  readonly lostAfterMs: number;
  /** A result whose `at` is ahead of the server clock by more than this is refused (core MAX_CLOCK_SKEW_MS). */
  readonly maxSkewMs: number;
  /** OPEN: a buffered result older than this is refused (the agent keeps results while it is offline). */
  readonly maxResultAgeMs: number;
  /** config.sync is built again this often and sent when it changed (other modules do not tell the gateway about changes). */
  readonly resyncMs: number;
  /**
   * A discover.result list of an agent is written at most once per this interval per API process (T-252 review), and at most once per
   * connection. The real agent sends one list per process start, again only after a reconnect that lost its acknowledgement.
   */
  readonly discoveryMinIntervalMs: number;
}

export const INTERIM_AGENT_PARAMS: AgentParams = Object.freeze({
  offlineSeverity: SHARED.severity,
  suppressWhen: SHARED.suppressWhen,
  recoveryForMaintenance: SHARED.recoveryForMaintenance,
  ackOnResolve: SHARED.ackOnResolve,
  secretDelivery: 'off' as const,
  lostAfterMs: AGENT_LOST_AFTER_S * 1000,
  maxSkewMs: 10 * 60_000,
  maxResultAgeMs: 24 * 60 * 60_000,
  resyncMs: 60_000,
  discoveryMinIntervalMs: 60_000,
});
