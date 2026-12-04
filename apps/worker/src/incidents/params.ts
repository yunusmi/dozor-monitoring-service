// The parameters of the incident engine. Most of them are open product questions (core/incidents has no defaults on purpose): the
// values below are INTERIM, one place for all of them, until the owner answers. They follow the letter of BUSINESS_LOGIC where it
// speaks and the baseline the core tests are written against where it does not. Changing one is a product decision, not a refactor.
import type { FlapWindow, LiftParams, QuorumParams, RepeatParams, RoundParams, SuppressWhen } from '@dozor/core/incidents';

export interface EngineParams {
  /** Q-16, Q-27, Q-29, Q-31, Q-41 and the closing parameters of core/incidents. */
  readonly round: RoundParams;
  /** The quorum without min_locations, which is a column of the check. */
  readonly quorum: Omit<QuorumParams, 'minLocations'>;
  /** Q-04. flap_n and flap_m are columns of the check. */
  readonly flapWindow: FlapWindow;
  readonly repeat: RepeatParams;
  readonly lift: LiftParams;
  /** How the root service of a check incident is matched against windows (one service: both readings agree). */
  readonly suppressWhen: SuppressWhen;
  /** Added to interval + timeout for the deadline of a round: a job may run until the next slot, then its write takes a moment. */
  readonly roundSlackMs: number;
}

export const INTERIM_ENGINE_PARAMS: EngineParams = Object.freeze({
  round: Object.freeze({
    // Q-16 open: the severity of an open incident is not raised.
    severityRaise: Object.freeze({ mode: 'ignore' as const }),
    // BUSINESS_LOGIC 4 opening 4: an open incident of the check is updated (last_alert), it does not move into a dependency incident.
    ownVsGrouping: 'own_first' as const,
    // Q-29 open.
    groupIntoMutedRoot: 'group' as const,
    muteExistingDuringWindow: true,
    // BUSINESS_LOGIC 4 opening 3 names "a failed dependency"; a healthy service in between does not cut the chain.
    groupThroughHealthyService: true,
    // Q-41 open: an unconfirmed failure counts as a success in the flapping window.
    unconfirmedCountsAs: 'ok' as const,
    // Q-27 open: the window is not restarted after a closing.
    windowAfterClose: 'keep' as const,
    // Q-31 open: no recovery message for an incident that was opened under the maintenance label.
    recoveryForMaintenance: false,
    // MTTA of an incident resolved straight from "triggered" stays empty.
    ackOnResolve: 'leave_null' as const,
  }),
  quorum: Object.freeze({
    // Fewer selected locations than min_locations: the quorum is lowered to what is selected (reported as misconfigured), so a check
    // run from one location still alerts. "block" would never open an incident for it.
    underProvisioned: 'use_available' as const,
    // Q-41 open.
    agentWithClouds: 'confirms_alone' as const,
    // Q-55 open: the reading of T-012.
    whenSilent: 'too_few_or_could_confirm' as const,
  }),
  // BUSINESS_LOGIC 4 opening 1: "flap_n of the last flap_m" (Q-04 open).
  flapWindow: 'lastM',
  repeat: Object.freeze({
    // BUSINESS_LOGIC 4 notifications: warning 15 min, critical 5 min.
    cooldownMs: Object.freeze({ warning: 15 * 60_000, critical: 5 * 60_000 }),
    // BUSINESS_LOGIC 4 escalation: an ack cancels everything that would page again.
    repeatWhenAcknowledged: false,
    muteExistingDuringWindow: true,
    repeatsForDeletedCheck: 'keep' as const,
    repeatsWhileNoData: 'keep' as const,
  }),
  // Q-29 open.
  lift: Object.freeze({ onWindowEnd: 'lift_and_notify' as const }),
  suppressWhen: 'all_services',
  roundSlackMs: 15_000,
});
