// A root incident resolved by a person: what happens to the incidents absorbed into it (grouped_into = the root).
//
// The spec (BUSINESS_LOGIC 4 opening 3) groups ALERTS: the alert of a dependent service joins the incident of the failed dependency as
// a row of incident_alerts, no incident of its own is opened. Those rows are part of the root and are resolved with it; nothing else
// is written for them. An incident of its own that a root absorbed exists only under Q-31 `group_first_absorb_own` (open; the engine's
// interim is `own_first`, which never absorbs). core/incidents says what becomes of it when the root no longer carries its alarm,
// "closes" included (opening.ts OwnVsGrouping, escalation.ts item 10): it is RELEASED, it speaks again, and its own check decides when it
// closes ("Manually: resolved (if the check still fails, the incident opens again by the general rules)", BUSINESS_LOGIC 4 closing).
// It is not resolved with the root: its check may still be failing.
//
// The release is core's (opening.ts `released` / `release`): grouped_into and escalation_waits cleared with a `released` note; an
// incident nobody was ever told about (lifted while it was absorbed) also gets its step 0 now (`first_notice`, the step-0 audience)
// and its timer armed with the wait after step 0 of its own copy. A muted incident (the label, or a window under
// muteExistingDuringWindow) is not released, as core's round does not release it: the timer, a repeat or a round does when it speaks.
// core has no exported function for this branch alone, so it is rebuilt here; release.test.ts pins it against core's decideRound
// release of an own incident whose root is gone.
//
// Lock order: the company (KEY SHARE), the root (FOR NO KEY UPDATE, by the caller), then the absorbed incidents in id order.
import {
  armAfter,
  brokenColumn,
  expectOf,
  type EscalationGap,
  type Incident,
  type IncidentChange,
  type IncidentEventDraft,
  type IncidentPatch,
  isSuppressedByMaintenance,
  scheduleEscalation,
  SPEAKING,
  type TimerCommand,
} from '@dozor/core/incidents';
import { INTERIM_MANUAL_PARAMS, type Query, windows, writeChange } from './escalate.ts';
import { gapAfterStepZero } from './policy.ts';
import { INCIDENT_COLUMNS, toIncident } from './rows.ts';

/**
 * At most this many absorbed incidents are released with one resolve (a warning names the root). The rest stay absorbed into a resolved
 * root: a triggered one with a timer is released by the escalation timer within its recheck (60 s); an acknowledged one, or a labelled
 * one whose escalate_at is null, is not picked up by the timer and stays absorbed until a repeat or a failing round of its check.
 */
export const MAX_RELEASED = 1000;

export interface ReleaseInput {
  readonly at: number;
  /** Muted now: the label, or a window over its service under muteExistingDuringWindow. */
  readonly muted: boolean;
  /** The wait after step 0 of the incident's own copy (for a first_notice). */
  readonly gap: EscalationGap;
}

export type ReleaseDecision =
  | { readonly kind: 'none'; readonly reason: 'not_absorbed' | 'resolved' | 'muted' }
  /** A column the release reads is broken: nothing is written (as core's round refuses an own incident it cannot read). */
  | { readonly kind: 'invalid'; readonly field: string }
  | { readonly kind: 'release'; readonly change: IncidentChange; readonly problem: string | null };

// core opening.ts stepZeroOwed: lifted while it was absorbed, never told.
const stepZeroOwed = (i: Incident): boolean => i.lastStepAt === null && i.lastNotifiedAt === null && i.status === 'triggered';

/** core opening.ts `release` (released + the expectations), for an incident whose root was resolved. Pure. */
export function decideRelease(incident: Incident, input: ReleaseInput): ReleaseDecision {
  const broken = brokenColumn(incident, ...SPEAKING);
  if (broken !== null) return { kind: 'invalid', field: broken };
  if (incident.groupedInto === null) return { kind: 'none', reason: 'not_absorbed' };
  if (incident.status === 'resolved') return { kind: 'none', reason: 'resolved' };
  if (input.muted) return { kind: 'none', reason: 'muted' };
  const { at } = input;
  const events: IncidentEventDraft[] = [{ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: incident.groupedInto } }];
  if (!stepZeroOwed(incident)) {
    const patch: IncidentPatch = { groupedInto: null, escalationWaits: null };
    return { kind: 'release', problem: null, change: { incidentId: incident.id, incident: { ...incident, ...patch }, patch, expect: expectOf(incident, 'status', 'groupedInto'), events, timers: [] } };
  }
  const armed = armAfter(input.gap, at);
  const patch: IncidentPatch = { groupedInto: null, lastNotifiedAt: at, lastStepAt: at, escalateAt: armed.escalateAt, escalationWaits: null };
  const cancel: TimerCommand = { kind: 'cancel', incidentId: incident.id, name: 'escalate' };
  const timers = armed.escalateAt === null ? [cancel] : [cancel, scheduleEscalation(incident, armed.escalateAt)];
  return {
    kind: 'release',
    problem: armed.problem,
    change: {
      incidentId: incident.id,
      incident: { ...incident, ...patch },
      patch,
      expect: expectOf(incident, 'status', 'groupedInto', 'lastNotifiedAt', 'lastStepAt', 'escalateAt'),
      events: [...events, { type: 'notified', at, actorId: null, data: { reason: 'first_notice' } }],
      timers,
    },
  };
}

export interface Released {
  readonly incidentId: string;
  readonly envId: string;
  readonly messages: number;
}

/**
 * The incidents absorbed into `rootId` that are still open, locked FOR NO KEY UPDATE in id order (waiting, never skipping), each
 * released by core's rule with its events and outbox rows. Returns those released; the caller audits and publishes them.
 * Only those in the environment of the root (`rootEnvId`): the engine absorbs only within one environment, and a row that says
 * otherwise must not let a caller who may change the root (and maybe nothing else) release, audit and publish an incident elsewhere.
 */
export async function releaseAbsorbed(
  query: Query,
  orgId: string,
  rootId: string,
  rootEnvId: string,
  now: number,
  newId: () => string,
  warn: (event: string, fields: Readonly<Record<string, unknown>>) => void,
): Promise<Released[]> {
  const rows = await query(
    `SELECT ${INCIDENT_COLUMNS}, escalation_policy_snapshot, policy_id FROM incidents
      WHERE org_id = $1 AND grouped_into = $2 AND env_id = $3 AND status <> 'resolved' ORDER BY id LIMIT $4 FOR NO KEY UPDATE`,
    [orgId, rootId, rootEnvId, MAX_RELEASED + 1],
  );
  if (rows.length > MAX_RELEASED) warn('incident.release_overflow', { orgId, incidentId: rootId, max: MAX_RELEASED });
  const open = rows.slice(0, MAX_RELEASED);
  const muteWindows = open.length === 0 ? [] : await windows(query, orgId, now);
  const out: Released[] = [];
  for (const row of open) {
    const incident = toIncident(row);
    const inWindow = incident.rootServiceId !== null && isSuppressedByMaintenance(muteWindows, incident.rootServiceId, now);
    const muted = incident.maintenance || (INTERIM_MANUAL_PARAMS.escalate.muteExistingDuringWindow && inWindow);
    const policyId = typeof row['policy_id'] === 'string' ? row['policy_id'] : null;
    const decided = decideRelease(incident, { at: now, muted, gap: gapAfterStepZero(row['escalation_policy_snapshot'], incident.planBase, policyId) });
    if (decided.kind === 'invalid') {
      // Keys only, never a value of the row; the incident stays absorbed and the timer path reports it as well.
      warn('incident.release_invalid', { orgId, incidentId: incident.id, field: decided.field });
      continue;
    }
    if (decided.kind === 'none') continue;
    if (decided.problem !== null) warn('incident.release_warnings', { orgId, incidentId: incident.id, warnings: [decided.problem] });
    const messages = await writeChange(query, orgId, decided.change, newId, true, warn);
    out.push({ incidentId: incident.id, envId: incident.envId, messages });
  }
  return out;
}
