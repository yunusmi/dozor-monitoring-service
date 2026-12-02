import { carriesFor } from './grouping.ts';
import { isSuppressWhen, mutedUntil } from './maintenance.ts';
import type { MuteScope } from './maintenance.ts';
import {
  brokenColumn,
  expectOf,
  firstInvalid,
  isBool,
  isFiniteNumber,
  isPositive,
  MAX_CLOCK_SKEW_MS,
  oneOf,
  SPEAKING,
} from './types.ts';
import type { Incident, IncidentChange, IncidentEventDraft, IncidentPatch, Severity } from './types.ts';

// Every field is an open decision; none has a default.
export interface RepeatParams {
  // Given by the caller (BUSINESS_LOGIC: warning 15 min, critical 5 min).
  readonly cooldownMs: Readonly<Record<Severity, number>>;
  readonly repeatWhenAcknowledged: boolean;
  // Whether an open maintenance window mutes repeats of an incident opened before the window (Q-29).
  readonly muteExistingDuringWindow: boolean;
  // Repeats for an incident whose check was deleted/disabled (it waits for the janitor).
  readonly repeatsForDeletedCheck: 'keep' | 'mute';
  // Repeats while the check's agent is offline and its results are no_data.
  readonly repeatsWhileNoData: 'keep' | 'mute';
}

export interface RepeatInput {
  readonly at: number;
  readonly mute: MuteScope;
  // The incident that groupedInto points to, as loaded; null when it is not absorbed or that row does not exist.
  readonly root: Incident | null;
  readonly checkDeleted: boolean;
  // The agent of the check is offline or its last round was blind.
  readonly checkNoData: boolean;
  readonly params: RepeatParams;
}

export type RepeatSkip =
  'resolved' | 'maintenance' | 'grouped' | 'window' | 'acknowledged' | 'deleted_check' | 'no_data' | 'cooldown';

// `warnings`: input that was broken and worked around (a root row that cannot be read); to be reported.
export type RepeatDecision =
  // sends "repeat": along the repeat routes of the incident; "first_notice": step 0 of an incident never told, to the audience
  // of an opening notification (escalation.ts, item 3), not along the repeat routes.
  | {
      readonly status: 'notify';
      readonly sends: 'repeat' | 'first_notice';
      readonly change: IncidentChange;
      readonly warnings: readonly string[];
    }
  // nextAt: when a refusal ends by itself (cooldown, window), otherwise null. A repeat has no timer of its own: ask again on
  // the next failing round or tick, a refusal consumes nothing.
  | {
      readonly status: 'skip';
      readonly reason: RepeatSkip;
      readonly nextAt: number | null;
      readonly warnings: readonly string[];
    }
  | { readonly status: 'invalid'; readonly field: string };

// Repeat notification by cooldown, counted from last_notified_at. started_at is never touched. Invalid input sends nothing.
// A repeat and an escalation step at the same instant: see escalation.ts, item 11.
export function decideRepeatNotification(incident: Incident, input: RepeatInput): RepeatDecision {
  const { at, params: p } = input;
  const field =
    brokenColumn(incident, ...SPEAKING) ??
    firstInvalid([
      ['at', isFiniteNumber(at)],
      ['mute.suppressWhen', isSuppressWhen(input.mute.suppressWhen)],
      ['checkDeleted', isBool(input.checkDeleted)],
      ['checkNoData', isBool(input.checkNoData)],
      ['params.cooldownMs.warning', isPositive(p.cooldownMs.warning)],
      ['params.cooldownMs.critical', isPositive(p.cooldownMs.critical)],
      ['params.repeatWhenAcknowledged', isBool(p.repeatWhenAcknowledged)],
      ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
      ['params.repeatsForDeletedCheck', oneOf(p.repeatsForDeletedCheck, 'keep', 'mute')],
      ['params.repeatsWhileNoData', oneOf(p.repeatsWhileNoData, 'keep', 'mute')],
    ]);
  if (field !== null) return { status: 'invalid', field };
  // A root row that cannot be read carries nobody's alarm (escalation.ts, item 10).
  const rootBroken = input.root === null ? null : brokenColumn(input.root, ...SPEAKING);
  const root = rootBroken === null ? input.root : null;
  const warnings = rootBroken === null ? [] : [`root ${rootBroken}`];
  const skip = (reason: RepeatSkip, nextAt: number | null = null): RepeatDecision => ({
    status: 'skip',
    reason,
    nextAt,
    warnings,
  });
  if (incident.status === 'resolved') return skip('resolved');
  if (incident.maintenance) return skip('maintenance');
  // Silent only while the incident it is absorbed into carries the alarm (grouping.ts); otherwise it speaks again.
  const release = incident.groupedInto !== null;
  if (release && root?.id === incident.groupedInto && carriesFor(root, incident, false)) return skip('grouped');
  const windowEnd = p.muteExistingDuringWindow ? mutedUntil(input.mute, at) : null;
  if (windowEnd !== null) return skip('window', windowEnd);
  if (incident.status === 'acknowledged' && !p.repeatWhenAcknowledged) return skip('acknowledged');
  if (input.checkDeleted && p.repeatsForDeletedCheck === 'mute') return skip('deleted_check');
  if (input.checkNoData && p.repeatsWhileNoData === 'mute') return skip('no_data');
  // A last notification further in the future than clocks disagree is broken and would mute the repeats for good.
  const last = incident.lastNotifiedAt;
  if (last !== null && last <= at + MAX_CLOCK_SKEW_MS) {
    const nextAt = last + p.cooldownMs[incident.severity];
    if (at < nextAt) return skip('cooldown', nextAt);
  }
  const patch: IncidentPatch = { lastNotifiedAt: at };
  const events: IncidentEventDraft[] = [];
  if (release) {
    patch.groupedInto = null;
    patch.escalationWaits = null;
    events.push({ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: incident.groupedInto } });
  }
  // Lifted while absorbed and never told: this message is its step 0 (escalation.ts, item 10). The timer then waits the gap
  // after step 0 from now, so no round needs to come and nobody waits a whole first gap for it.
  const stepZero = incident.lastStepAt === null && incident.lastNotifiedAt === null;
  if (stepZero) patch.lastStepAt = at;
  events.push({ type: 'notified', at, actorId: null, data: { reason: stepZero ? 'first_notice' : 'repeat' } });
  return {
    status: 'notify',
    sends: stepZero ? 'first_notice' : 'repeat',
    warnings,
    change: {
      incidentId: incident.id,
      incident: { ...incident, ...patch },
      patch,
      expect: expectOf(
        incident,
        'status',
        'severity',
        'maintenance',
        'groupedInto',
        'lastNotifiedAt',
        'escalateAt',
        'lastStepAt',
      ),
      events,
      timers: [],
    },
  };
}
