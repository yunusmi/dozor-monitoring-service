// The parameters of the incident engine. Most of them are open product questions (core/incidents has no defaults on purpose): the
// values below are INTERIM, one place for all of them, until the owner answers. They follow the letter of BUSINESS_LOGIC where it
// speaks and the baseline the core tests are written against where it does not. Changing one is a product decision, not a refactor.
//
// The company's alert rules (T-339, alert-rules.ts) set flap_n / flap_m / min_locations and the cooldowns per environment; the values of
// `repeat.cooldownMs` below are then only the fallback of the interim rules (alert-rules.ts INTERIM_ALERT_RULES has the same 15 / 5 min).
// Everything else here stays a parameter of the engine: the rules never change an open question.
import type { FlapWindow, LiftParams, QuorumParams, RepeatParams, RoundParams, SuppressWhen } from '@dozor/core/incidents';
import type { CheckColumnsVsRules, QuorumAboveLocations } from './alert-rules.ts';

export interface RulesParams {
  /** OPEN (T-339): the check's own flap_n / flap_m / min_locations against the company rules, see alert-rules.ts. */
  readonly checkColumns: CheckColumnsVsRules;
  /** A cooldown of 0 minutes (the contract allows it) as core takes it: a positive number of ms, see alert-rules.ts cooldownsMs. */
  readonly zeroCooldownMs: number;
  /** INTERIM (owner question next to Q-20): a rules quorum above the locations a check counts, see alert-rules.ts clampQuorum. */
  readonly quorumAboveLocations: QuorumAboveLocations;
}

export interface EngineParams {
  /** Q-16, Q-27, Q-29, Q-31, Q-41 and the closing parameters of core/incidents. */
  readonly round: RoundParams;
  /** The quorum without min_locations, which comes from the check and the alert rules. */
  readonly quorum: Omit<QuorumParams, 'minLocations'>;
  /** Q-04. flap_n and flap_m come from the check and the alert rules. */
  readonly flapWindow: FlapWindow;
  /** cooldownMs is replaced per environment by the alert rules (alert-rules.ts cooldownsMs). */
  readonly repeat: RepeatParams;
  /** How the alert rules are applied. */
  readonly rules: RulesParams;
  readonly lift: LiftParams;
  /** How the root service of a check incident is matched against windows (one service: both readings agree). */
  readonly suppressWhen: SuppressWhen;
  /**
   * Added to interval + timeout for the deadline of a round: a job may start until the next slot (its expiry), run for its timeout plus
   * the run margin of the consumer, then be written within the write timeout of the consumer (jobs/consumer.ts: marginMs and
   * writeTimeoutMs, 10 s each by default). A result inside these limits is never judged missing.
   */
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
    // BUSINESS_LOGIC 3/4: a failure is confirmed by at least min_locations points (Q-20 open). A check with fewer locations never
    // confirms one; the engine reports it once per check (incident.quorum_misconfigured).
    underProvisioned: 'block' as const,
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
  rules: Object.freeze({
    // OPEN (T-339 report): a column the check changed from its DATA_MODEL default wins, otherwise the company rules. Keeps what every
    // check did before the rules (all columns at their defaults equal the interim rules) and a one-location check's min_locations 1.
    checkColumns: 'check_when_changed' as const,
    // "No cooldown" (0 min): a repeat may go with every failing round.
    zeroCooldownMs: 1,
    // INTERIM (T-339 review I1): one company-wide min_locations must not silence a check that runs from fewer locations; logged once
    // per check and rules version as incident.quorum_clamped.
    quorumAboveLocations: 'clamp' as const,
  }),
  // Q-29 open.
  lift: Object.freeze({ onWindowEnd: 'lift_and_notify' as const }),
  suppressWhen: 'all_services',
  // consumer marginMs (10 s) + writeTimeoutMs (10 s), see jobs/consumer.ts.
  roundSlackMs: 20_000,
});
