// What a confirmed and tripped failure does. Internal: the only caller is decideRound (round.ts), which guarantees that the
// same round does not close anything.
import { carriesFor, findRoot } from './grouping.ts';
import type { DependencyInput } from './grouping.ts';
import { isSuppressedByMaintenance } from './maintenance.ts';
import type { MaintenanceWindow } from './maintenance.ts';
import {
  armAfter,
  brokenColumn,
  expectOf,
  firstInvalid,
  isBool,
  isFiniteNumber,
  isId,
  oneOf,
  scheduleEscalation,
  SPEAKING,
} from './types.ts';
import type {
  EscalationGap,
  ExpectKey,
  Incident,
  IncidentChange,
  IncidentEventDraft,
  IncidentPatch,
  Severity,
  TimerCommand,
} from './types.ts';

export interface CheckRef {
  readonly id: string;
  readonly serviceId: string;
  readonly envId: string;
  readonly severity: Severity;
}

// Q-16: whether a Warning -> Critical raise on an open incident changes it, and whether it notifies at once. A raise that
// should notify while a window mutes the incident is not made yet: it stays due and happens on a failing round after it.
export type SeverityRaisePolicy = { readonly mode: 'ignore' } | { readonly mode: 'raise'; readonly notifyImmediately: boolean };

// Q-31: a check that already has its own open incident while a dependency fails.
//  - "own_first": it stays with its own incident.
//  - "group_first_absorb_own": the alert goes to the dependency incident, and the own incident falls silent (groupedInto:
//    no repeats, its timer only waits) as long as the dependency incident carries the alarm: triggered, not muted,
//    escalating, at least as severe (grouping.ts carries). An acknowledged own incident is absorbed whatever the root does.
//    When the root stops carrying it, closes or the check fails while it is gone, the own incident speaks again: its timer
//    goes on from where it was, its repeats from its last notification.
//  - "group_first_keep_own": the alert goes to the dependency incident, the own timers and repeats run beside the root's.
export type OwnVsGrouping = 'own_first' | 'group_first_absorb_own' | 'group_first_keep_own';

// Every field is an open product decision; none has a default.
export interface OpenParams {
  readonly severityRaise: SeverityRaisePolicy; // Q-16
  readonly ownVsGrouping: OwnVsGrouping; // Q-31
  // Q-29: an alert that is not in a window itself and a root that is muted by one: join it, or look past it.
  readonly groupIntoMutedRoot: 'group' | 'open_own';
  // Q-29: whether a window mutes an incident that was opened before it.
  readonly muteExistingDuringWindow: boolean;
  // Whether A -> B -> C groups A into C's incident while B itself is healthy.
  readonly groupThroughHealthyService: boolean;
}

// Whether the newly failed critical check of this alert row has already had its one notification (Q-28):
//  - "none": the check has not been critical in this incident yet;
//  - "owed": it became critical while the incident was muted, the notification is still due;
//  - "done": notified, or the incident was escalating anyway, or the check's own incident already woke somebody.
export type AlertWake = 'none' | 'owed' | 'done';

// A row of incident_alerts(incident_id, check_id, first_at, last_at, count) + wake.
export interface ExistingAlert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly wake: AlertWake;
}

// isNew: INSERT (first_at = last_at = at, count = 1), an existing row is a conflict. Otherwise UPDATE last_at = at,
// count = count + 1, wake = wake WHERE wake = expectWake (the value as it was read, also a broken one); zero rows are a
// conflict. See Expect for what a conflict means.
export interface AlertUpsert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly at: number;
  readonly isNew: boolean;
  readonly expectWake: string | null;
  readonly wake: AlertWake;
}

export interface FailureContext {
  // Processing time; becomes started_at of a new incident.
  readonly at: number;
  readonly check: CheckRef;
  // Open incidents of the environment; resolved ones and other environments are ignored.
  readonly openIncidents: readonly Incident[];
  // Alert rows of the open incidents; only the rows of this check are read.
  readonly alerts: readonly ExistingAlert[];
  readonly dependency: DependencyInput;
  readonly maintenanceWindows: readonly MaintenanceWindow[];
  readonly newIncidentId: string;
  // The wait after step 0 of the policy that a new incident of this check would get. Only an opening reads it; a broken
  // one never stops a round (see EscalationGap).
  readonly escalation: EscalationGap;
  readonly params: OpenParams;
}

export type FailureOutcome =
  // The precondition of the insert is the unique index of one open incident per check and environment; a violation is a
  // conflict like any other (see Expect).
  | {
      readonly action: 'open';
      readonly incident: Incident;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: IncidentChange['timers'];
      readonly alert: AlertUpsert;
      readonly notify: boolean;
    }
  // The check's own incident is still open.
  | { readonly action: 'update'; readonly change: IncidentChange; readonly alert: AlertUpsert; readonly notify: boolean }
  // The alert joins a dependency incident; `own` silences (absorbs) or releases the check's own incident, if that changes.
  | {
      readonly action: 'group';
      readonly change: IncidentChange;
      readonly alert: AlertUpsert;
      readonly own: IncidentChange | null;
      readonly notify: boolean;
    };

export function invalidOpenField(input: FailureContext): string | null {
  const { check, params: p } = input;
  return firstInvalid([
    ['check.serviceId', isId(check.serviceId)],
    ['check.severity', oneOf(check.severity, 'warning', 'critical')],
    ['newIncidentId', isId(input.newIncidentId)],
    ['dependency.kind', oneOf(input.dependency.kind, 'graph', 'resolved')],
    ['params.severityRaise', oneOf(p.severityRaise.mode, 'ignore', 'raise')],
    ['params.severityRaise', p.severityRaise.mode !== 'raise' || isBool(p.severityRaise.notifyImmediately)],
    ['params.ownVsGrouping', oneOf(p.ownVsGrouping, 'own_first', 'group_first_absorb_own', 'group_first_keep_own')],
    ['params.groupIntoMutedRoot', oneOf(p.groupIntoMutedRoot, 'group', 'open_own')],
    ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
    ['params.groupThroughHealthyService', isBool(p.groupThroughHealthyService)],
  ]);
}

const READ: readonly ExpectKey[] = ['status', 'severity', 'maintenance', 'groupedInto', 'escalateAt', 'escalationWaits'];
const READ_TO_NOTIFY: readonly ExpectKey[] = [...READ, 'escalationLevel', 'lastNotifiedAt', 'lastStepAt'];

export type FailureResult =
  { readonly outcome: FailureOutcome; readonly warnings: readonly string[] } | { readonly invalid: string };

export function decideFailure(input: FailureContext, roundAt: number): FailureResult {
  const { at, check, params } = input;
  const open = input.openIncidents.filter((i) => i.status !== 'resolved' && i.envId === check.envId);
  // The own incident is found by the unique index (check, environment), whatever else its row says: a row with a broken
  // kind must not let a second incident open against the index.
  const own = open.find((i) => i.rootCheckId === check.id && i.kind !== 'agent_offline') ?? null;
  const ownBroken = own === null ? null : brokenColumn(own, ...SPEAKING);
  if (ownBroken !== null) return { invalid: `own ${ownBroken}` };
  const warnings: string[] = [];
  const candidates = open.filter((i) => {
    if (i.kind !== 'check' || i.id === own?.id) return false;
    const broken = brokenColumn(i, ...SPEAKING);
    if (broken !== null) warnings.push(`${i.id}: ${broken}`); // never a root; somebody is woken instead
    return broken === null;
  });
  const inWindow = (serviceId: string | null): boolean =>
    serviceId !== null && isSuppressedByMaintenance(input.maintenanceWindows, serviceId, at);
  const checkInWindow = inWindow(check.serviceId);
  const isMuted = (i: Incident, serviceId: string | null): boolean =>
    i.maintenance || (params.muteExistingDuringWindow && inWindow(serviceId));
  const ctx: Ctx = { input, warnings, ownMuted: own !== null && isMuted(own, check.serviceId) };

  if (own === null || params.ownVsGrouping !== 'own_first') {
    const root = findRoot({
      serviceId: check.serviceId,
      ownId: own?.id ?? null,
      open: own === null ? candidates : [...candidates, own],
      dependency: input.dependency,
      groupThroughHealthyService: params.groupThroughHealthyService,
      accepts: (r) =>
        !isMuted(r, r.rootServiceId) ||
        // A muted root must not silence an incident that already speaks for itself.
        ((checkInWindow || params.groupIntoMutedRoot === 'group') && (own === null || own.groupedInto === r.id || ctx.ownMuted)),
    });
    if (root !== null) {
      const rootMuted = isMuted(root, root.rootServiceId);
      return { outcome: group(ctx, root, own, rootMuted, checkInWindow || rootMuted), warnings };
    }
  }
  if (own !== null) return { outcome: updateOwn(ctx, own), warnings };
  return { outcome: openNew(ctx, roundAt, checkInWindow), warnings };
}

interface Ctx {
  readonly input: FailureContext;
  readonly warnings: string[];
  readonly ownMuted: boolean;
}

interface Raise {
  readonly severity?: Severity;
  readonly events: readonly IncidentEventDraft[];
  readonly notify: boolean;
}

// Q-16. Only warning -> critical, never down.
function raiseSeverity(target: Incident, input: FailureContext, muted: boolean): Raise {
  const policy = input.params.severityRaise;
  if (policy.mode !== 'raise' || target.severity !== 'warning' || input.check.severity !== 'critical') {
    return { events: [], notify: false };
  }
  // Nobody has been told about a labelled incident yet: its lift will notify with the new severity.
  if (policy.notifyImmediately && muted && !target.maintenance) return { events: [], notify: false };
  return {
    severity: 'critical',
    events: [
      {
        type: 'note',
        at: input.at,
        actorId: null,
        data: { kind: 'severity_raised', from: 'warning', to: 'critical' },
      },
    ],
    notify: policy.notifyImmediately && !muted,
  };
}

const notified = (at: number, reason: string): IncidentEventDraft => ({ type: 'notified', at, actorId: null, data: { reason } });

// Every change of an incident by a failing round: last_alert, an optional raise, an optional notification.
function touch(
  target: Incident,
  at: number,
  raise: Raise,
  extra: {
    patch: IncidentPatch;
    events: readonly IncidentEventDraft[];
    reason: string | null;
    timers?: readonly TimerCommand[];
  },
): IncidentChange {
  // A broken last_alert_at is repaired, not a reason to stop.
  const before = isFiniteNumber(target.lastAlertAt) ? target.lastAlertAt : at;
  const patch: IncidentPatch = { lastAlertAt: Math.max(before, at), ...extra.patch };
  if (raise.severity !== undefined) patch.severity = raise.severity;
  const reason = raise.notify ? 'severity_raised' : extra.reason;
  if (reason !== null) patch.lastNotifiedAt = at;
  return {
    incidentId: target.id,
    incident: { ...target, ...patch },
    patch,
    expect: expectOf(target, ...(reason === null ? READ : READ_TO_NOTIFY)),
    events: [...extra.events, ...raise.events, ...(reason === null ? [] : [notified(at, reason)])],
    timers: extra.timers ?? [],
  };
}

const notifies = (c: IncidentChange): boolean => c.patch.lastNotifiedAt !== undefined;

function alertRow(ctx: Ctx, incidentId: string, wake: (before: AlertWake) => AlertWake): AlertUpsert {
  const { input } = ctx;
  const row = input.alerts.find((a) => a.incidentId === incidentId && a.checkId === input.check.id);
  const stored: unknown = row?.wake;
  const known: AlertWake = stored === 'owed' || stored === 'done' ? stored : 'none';
  if (row !== undefined && stored !== known) ctx.warnings.push(`alert ${incidentId}/${input.check.id}: wake`);
  return {
    incidentId,
    checkId: input.check.id,
    at: input.at,
    isNew: row === undefined,
    expectWake: row === undefined ? null : String(stored),
    wake: wake(known),
  };
}

function group(ctx: Ctx, root: Incident, own: Incident | null, rootMuted: boolean, muted: boolean): FailureOutcome {
  const { input } = ctx;
  const { at, check } = input;
  const raise = raiseSeverity(root, input, muted);
  // Judged before the raise: nobody is woken for a critical failure by an incident that is a warning, acknowledged by
  // somebody, or not escalating any more (its plan ended or it has none).
  // Nor by one whose timer only waits (escalationWaits: a window, a deleted check or missing data muted by a parameter).
  const quiet =
    root.severity === 'warning' || root.status === 'acknowledged' || root.escalateAt === null || root.escalationWaits !== null;
  const ownChange = ownAgainst(ctx, own, root, rootMuted);
  const ownAfter = ownChange?.incident ?? own;
  // The own critical incident already woke somebody: it was acknowledged, or its own chain goes on. An unanswered page alone
  // does not count. (An own incident absorbed into this root needs no rule: the root carries the alarm, so it is not quiet.)
  const ownAwake =
    ownAfter !== null &&
    ownAfter.severity === 'critical' &&
    ownAfter.lastNotifiedAt !== null &&
    (ownAfter.status === 'acknowledged' || (ownAfter.groupedInto === null && !ctx.ownMuted && ownAfter.escalateAt !== null));
  // In a window the notification is owed; it is dropped silently afterwards if somebody is awake by then.
  const alert = alertRow(ctx, root.id, (before) => {
    if (check.severity !== 'critical' || before === 'done') return before;
    return muted ? 'owed' : 'done';
  });
  // Q-28: one notification per newly failed critical check in a quiet incident. The alert row remembers it, so neither the
  // next failing round nor a redelivery repeats it, and one that fell into a window is made up for after it.
  const wakes = alert.wake === 'done' && alert.expectWake !== 'done' && quiet && !ownAwake;
  const change = touch(root, at, raise, {
    patch: {},
    events: alert.isNew ? [{ type: 'grouped', at, actorId: null, data: { checkId: check.id, serviceId: check.serviceId } }] : [],
    reason: wakes ? 'critical_in_quiet_root' : null,
  });
  const notify = notifies(change) || (ownChange !== null && notifies(ownChange));
  return { action: 'group', change, alert, own: ownChange, notify };
}

// Absorb the own incident into the root, release it, or leave it as it is.
function ownAgainst(ctx: Ctx, own: Incident | null, root: Incident, rootMuted: boolean): IncidentChange | null {
  if (own === null || ctx.input.params.ownVsGrouping !== 'group_first_absorb_own') return null;
  const absorbs = own.status === 'acknowledged' || carriesFor(root, own, rootMuted);
  if (absorbs) return own.groupedInto === root.id ? null : absorb(own, root, ctx.input.at);
  return own.groupedInto === null || ctx.ownMuted ? null : release(ctx, own);
}

// Lifted while it was absorbed: nobody was ever told about it, so its release sends step 0 (escalation.ts, item 10). A
// labelled incident is never released (it is muted), so the label needs no test here.
const stepZeroOwed = (i: Incident): boolean => i.lastStepAt === null && i.lastNotifiedAt === null && i.status === 'triggered';

// What a release writes: the pointer, and for a never notified incident its step 0 and the timer after it.
function released(ctx: Ctx, own: Incident): { patch: IncidentPatch; events: IncidentEventDraft[]; timers: TimerCommand[] } {
  const { at } = ctx.input;
  const events: IncidentEventDraft[] = [
    { type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: own.groupedInto } },
  ];
  // A released incident does not wait for its root any more: whatever it recorded as its wait is cleared.
  if (!stepZeroOwed(own)) return { patch: { groupedInto: null, escalationWaits: null }, events, timers: [] };
  const armed = armAfter(ctx.input.escalation, at);
  if (armed.problem !== null) ctx.warnings.push(armed.problem);
  const patch: IncidentPatch = {
    groupedInto: null,
    lastNotifiedAt: at,
    lastStepAt: at,
    escalateAt: armed.escalateAt,
    escalationWaits: null,
  };
  const cancel: TimerCommand = { kind: 'cancel', incidentId: own.id, name: 'escalate' };
  const timers = armed.escalateAt === null ? [cancel] : [cancel, scheduleEscalation(own, armed.escalateAt)];
  return { patch, events: [...events, notified(at, 'first_notice')], timers };
}

// The timer of the own incident is not touched: while it is absorbed the timer only waits (escalation.ts), so the chain
// neither starts again nor starves when the dependency flaps.
function absorb(own: Incident, root: Incident, at: number): IncidentChange {
  const patch: IncidentPatch = { groupedInto: root.id };
  return {
    incidentId: own.id,
    incident: { ...own, ...patch },
    patch,
    expect: expectOf(own, 'status', 'severity', 'groupedInto'),
    events: [{ type: 'note', at, actorId: null, data: { kind: 'absorbed', rootIncidentId: root.id } }],
    timers: [],
  };
}

// The own incident speaks again. Nothing else is sent: its timer was kept (the next step comes when it is due, at once if it
// is overdue) and its repeats count the cooldown from its last notification.
function release(ctx: Ctx, own: Incident): IncidentChange {
  const { patch, events, timers } = released(ctx, own);
  const notifies = patch.lastNotifiedAt !== undefined;
  return {
    incidentId: own.id,
    incident: { ...own, ...patch },
    patch,
    expect: notifies
      ? expectOf(own, 'status', 'groupedInto', 'lastNotifiedAt', 'lastStepAt', 'escalateAt')
      : expectOf(own, 'status', 'groupedInto'),
    events,
    timers,
  };
}

function updateOwn(ctx: Ctx, own: Incident): FailureOutcome {
  const { input } = ctx;
  const alert = alertRow(ctx, own.id, () => 'done');
  const raise = raiseSeverity(own, input, ctx.ownMuted);
  // No dependency incident speaks for it any more. While a window mutes it, it stays absorbed, so nothing is lost.
  const release = own.groupedInto !== null && !ctx.ownMuted ? released(ctx, own) : null;
  const firstNotice = release?.patch.lastNotifiedAt !== undefined;
  // touch sets lastNotifiedAt again (to the same instant) together with its event.
  const patch: IncidentPatch = { ...release?.patch };
  // A raise in the same round is made, but the first notice is the one message.
  const change = touch(own, input.at, firstNotice ? { ...raise, notify: false } : raise, {
    patch,
    events: release?.events.filter((e) => e.type !== 'notified') ?? [],
    reason: firstNotice ? 'first_notice' : null,
    timers: release?.timers ?? [],
  });
  return { action: 'update', change, alert, notify: notifies(change) };
}

// BUSINESS_LOGIC 4, opening, 4 and 5.
function openNew(ctx: Ctx, roundAt: number, muted: boolean): FailureOutcome {
  const { input } = ctx;
  const { at, check } = input;
  const armed = muted ? { escalateAt: null, problem: null } : armAfter(input.escalation, at);
  if (armed.problem !== null) ctx.warnings.push(armed.problem);
  const incident: Incident = {
    id: input.newIncidentId,
    kind: 'check',
    envId: check.envId,
    rootCheckId: check.id,
    rootServiceId: check.serviceId,
    agentId: null,
    severity: check.severity,
    status: 'triggered',
    startedAt: at,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: muted ? null : at,
    lastStepAt: muted ? null : at,
    lastAlertAt: at,
    escalateAt: armed.escalateAt,
    escalationWaits: null,
    maintenance: muted,
    groupedInto: null,
    openedRoundAt: roundAt,
    closedRoundAt: null,
  };
  const opened: IncidentEventDraft = {
    type: 'opened',
    at,
    actorId: null,
    data: { checkId: check.id, severity: check.severity, maintenance: muted },
  };
  return {
    action: 'open',
    incident,
    events: muted ? [opened] : [opened, notified(at, 'opened')],
    timers: armed.escalateAt === null ? [] : [scheduleEscalation(incident, armed.escalateAt)],
    alert: { incidentId: incident.id, checkId: check.id, at, isNew: true, expectWake: null, wake: 'done' },
    notify: !muted,
  };
}
