// The release of an absorbed incident (Q-31 `group_first_absorb_own`, opening.ts OwnVsGrouping): its root no longer carries its
// alarm, so it speaks again. One definition for every path that releases: a failing round of its own check (opening.ts, through
// decideRound) and a root resolved by a person (apps/api incidents release.ts, T-233/T-265).
//  - grouped_into and escalation_waits are cleared, with a `released` note;
//  - an incident nobody was ever told about (lifted while it was absorbed) gets its step 0 now (`first_notice`, the step-0
//    audience, escalation.ts item 10) and its timer armed with the wait after step 0 of its OWN policy copy;
//  - otherwise nothing is sent: its timer was kept (the next step comes when it is due, at once if it is overdue) and its
//    repeats count the cooldown from its last notification.
// A muted incident (the label, or a window under muteExistingDuringWindow) is not released: it stays absorbed, so nothing is
// lost, and the timer, a repeat or a round releases it when it speaks.
import { armAfter, brokenColumn, expectOf, isBool, isFiniteNumber, scheduleEscalation, SPEAKING } from './types.ts';
import type { EscalationGap, Incident, IncidentChange, IncidentEventDraft, IncidentPatch, TimerCommand } from './types.ts';

export interface ReleaseInput {
  readonly at: number;
  /** Muted now: the label, or a window over its service under muteExistingDuringWindow. The label is also read from the row. */
  readonly muted: boolean;
  /** The wait after step 0 of the incident's own policy copy (read only for a first_notice). */
  readonly gap: EscalationGap;
}

export type ReleaseDecision =
  | { readonly kind: 'none'; readonly reason: 'not_absorbed' | 'resolved' | 'muted' }
  /** A column the release reads, or an input, is broken: nothing is written (as a round refuses an incident it cannot read). */
  | { readonly kind: 'invalid'; readonly field: string }
  /** problem: a broken gap, armed like "unknown" (now); the caller reports it. */
  | { readonly kind: 'release'; readonly change: IncidentChange; readonly problem: string | null };

// Lifted while it was absorbed: nobody was ever told about it. Only a triggered incident is owed step 0.
const stepZeroOwed = (i: Incident): boolean => i.lastStepAt === null && i.lastNotifiedAt === null && i.status === 'triggered';

/**
 * The release itself, for an absorbed incident that is known to be open and not muted. Internal: decideRelease and opening.ts
 * call it; the expectations pin what the release read.
 */
export function releaseChange(own: Incident, at: number, gap: EscalationGap): { readonly change: IncidentChange; readonly problem: string | null } {
  const events: IncidentEventDraft[] = [{ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: own.groupedInto } }];
  // A released incident does not wait for its root any more: whatever it recorded as its wait is cleared.
  if (!stepZeroOwed(own)) {
    const patch: IncidentPatch = { groupedInto: null, escalationWaits: null };
    const change: IncidentChange = {
      incidentId: own.id,
      incident: { ...own, ...patch },
      patch,
      expect: expectOf(own, 'status', 'groupedInto'),
      events,
      timers: [],
    };
    return { change, problem: null };
  }
  const armed = armAfter(gap, at);
  const patch: IncidentPatch = { groupedInto: null, lastNotifiedAt: at, lastStepAt: at, escalateAt: armed.escalateAt, escalationWaits: null };
  const cancel: TimerCommand = { kind: 'cancel', incidentId: own.id, name: 'escalate' };
  const change: IncidentChange = {
    incidentId: own.id,
    incident: { ...own, ...patch },
    patch,
    expect: expectOf(own, 'status', 'groupedInto', 'lastNotifiedAt', 'lastStepAt', 'escalateAt'),
    events: [...events, { type: 'notified', at, actorId: null, data: { reason: 'first_notice' } }],
    timers: armed.escalateAt === null ? [cancel] : [cancel, scheduleEscalation(own, armed.escalateAt)],
  };
  return { change, problem: armed.problem };
}

/** Whether and how an incident absorbed into a root that no longer carries its alarm (e.g. resolved by a person) is released. Pure. */
export function decideRelease(incident: Incident, input: ReleaseInput): ReleaseDecision {
  const broken = brokenColumn(incident, ...SPEAKING);
  if (broken !== null) return { kind: 'invalid', field: broken };
  // Never fail open: a NaN instant would arm a NaN timer, an unknown "muted" would page a muted incident.
  if (!isFiniteNumber(input.at)) return { kind: 'invalid', field: 'input.at' };
  if (!isBool(input.muted)) return { kind: 'invalid', field: 'input.muted' };
  if (incident.groupedInto === null) return { kind: 'none', reason: 'not_absorbed' };
  if (incident.status === 'resolved') return { kind: 'none', reason: 'resolved' };
  if (input.muted || incident.maintenance) return { kind: 'none', reason: 'muted' };
  const { change, problem } = releaseChange(incident, input.at, input.gap);
  return { kind: 'release', change, problem };
}
