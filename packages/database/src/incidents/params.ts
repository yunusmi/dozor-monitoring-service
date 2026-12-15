// The round parameters of the incident engine (T-240: one copy; apps/worker incidents/params.ts INTERIM_ENGINE_PARAMS.round is this
// object, and the API's tests decide the engine's openings and releases with it). Most of them are open product questions
// (core/incidents has no defaults on purpose): the values are INTERIM until the owner answers. Changing one is a product decision.
import type { RoundParams } from '@dozor/core/incidents';

export const INTERIM_ROUND_PARAMS: RoundParams = Object.freeze({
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
});
