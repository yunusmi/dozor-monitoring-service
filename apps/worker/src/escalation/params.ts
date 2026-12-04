// The parameters of the escalation timer and of a manual escalation. Most of them are open product questions (core/incidents
// EscalateParams has no defaults on purpose): the values below are INTERIM, one place for all of them, until the owner answers. They
// follow the incident engine (../incidents/params.ts) wherever the same question was already answered there, so a repeat and a step of
// one incident never disagree. Changing one is a product decision, not a refactor.
import { type EscalateParams, isSuppressWhen, type SuppressWhen } from '@dozor/core/incidents';
import { INTERIM_ENGINE_PARAMS } from '../incidents/params.ts';

/**
 * Q-85 (4): a person escalates an incident nobody was told about yet (opened under the maintenance label, or lifted while it was
 * absorbed into a dependency incident: lastStepAt and lastNotifiedAt are both empty).
 *  - `step_only`: core byPerson as it is: the next step goes to its targets, step 0 is never sent.
 *  - `first_notice_and_step`: step 0 goes to its audience (reason `first_notice`, like the timer sends it) and the step to its
 *    targets, both in the same transaction, step 0 first.
 */
export type ManualNeverTold = 'step_only' | 'first_notice_and_step';

export interface EscalationParams {
  readonly escalate: EscalateParams;
  /** How the root service of an incident is matched against maintenance windows (the engine's value). */
  readonly suppressWhen: SuppressWhen;
  readonly manualNeverTold: ManualNeverTold;
}

export const INTERIM_ESCALATION_PARAMS: EscalationParams = Object.freeze({
  escalate: Object.freeze({
    // Q-29 open: the engine's value (a window mutes an incident opened before it).
    muteExistingDuringWindow: INTERIM_ENGINE_PARAMS.repeat.muteExistingDuringWindow,
    // Q-29 open: the engine's value (the label is lifted when the window ends and the failure goes on).
    onWindowEnd: INTERIM_ENGINE_PARAMS.lift.onWindowEnd,
    // The engine keeps the repeats of a deleted check and of a check without data; the steps go on alike.
    whileDeletedCheck: INTERIM_ENGINE_PARAMS.repeat.repeatsForDeletedCheck,
    whileNoData: INTERIM_ENGINE_PARAMS.repeat.repeatsWhileNoData,
    // A waiting timer (window, label, absorbed incident) looks again after a minute at most: a window may be shortened or deleted.
    recheckMs: 60_000,
    // Q-40, owner 2026-12-03: an acknowledged incident may be escalated by hand at any time, also before the due time.
    manualWhenAcknowledged: 'allow' as const,
    // OPEN (reported with T-051): a person escalates an incident muted by the label or a window. A person's explicit action pages.
    manualWhileMuted: 'allow' as const,
  }),
  suppressWhen: INTERIM_ENGINE_PARAMS.suppressWhen,
  // Q-85 (4) open: the interim of T-050 (DECISIONS 2026-12-05) is core byPerson as it is.
  manualNeverTold: 'step_only',
});

/** The first field of `params` that is not valid, null when all are (core checks EscalateParams itself on every decision). */
export function escalationParamsProblem(params: EscalationParams): string | null {
  const manual: unknown = params.manualNeverTold;
  if (manual !== 'step_only' && manual !== 'first_notice_and_step') return 'manualNeverTold';
  if (!isSuppressWhen(params.suppressWhen)) return 'suppressWhen';
  return null;
}
