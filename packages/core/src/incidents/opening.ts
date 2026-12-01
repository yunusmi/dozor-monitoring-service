// What a confirmed and tripped failure does. Internal: the only caller is decideRound (round.ts), which guarantees that the
// same round does not close anything.
import { findRoot } from './grouping.ts';
import type { DependencyInput } from './grouping.ts';
import { isSuppressedByMaintenance } from './maintenance.ts';
import type { MaintenanceWindow } from './maintenance.ts';
import { expectOf, firstInvalid, isBool, isId, isNullOr, isPositive, isValidIncident, oneOf, scheduleEscalation } from './types.ts';
import type {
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
export type SeverityRaisePolicy =
  { readonly mode: 'ignore' } | { readonly mode: 'raise'; readonly notifyImmediately: boolean };

// Q-31: a check that already has its own open incident while a dependency fails.
//  - "own_first": it stays with its own incident.
//  - "group_first_absorb_own": it goes to the dependency incident, and the own incident stays open but silent
//    (groupedInto, no timers, no repeats) until the dependency incident is closed and the check still fails.
//  - "group_first_keep_own": it goes to the dependency incident, and the own timers and repeats run beside the root's.
export type OwnVsGrouping = 'own_first' | 'group_first_absorb_own' | 'group_first_keep_own';

// Every field is an open product decision; none has a default.
export interface OpenParams {
  readonly severityRaise: SeverityRaisePolicy; // Q-16
  // The gap after the opening notification (oncall step 0); null = no policy, nothing is scheduled.
  readonly escalationDelayMs: number | null;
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
//  - "done": notified, or somebody was being woken for it anyway.
export type AlertWake = 'none' | 'owed' | 'done';

// A row of incident_alerts(incident_id, check_id, first_at, last_at, count) + wake.
export interface ExistingAlert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly wake: AlertWake;
}

// isNew: INSERT (first_at = last_at = at, count = 1), an existing row is a conflict. Otherwise UPDATE last_at = at,
// count = count + 1, wake = wake WHERE wake = expectWake; zero rows are a conflict. See Expect for what a conflict means.
export interface AlertUpsert {
  readonly incidentId: string;
  readonly checkId: string;
  readonly at: number;
  readonly isNew: boolean;
  readonly expectWake: AlertWake | null;
  readonly wake: AlertWake;
}

export interface FailureContext {
  // Processing time; becomes started_at of a new incident.
  readonly at: number;
  readonly check: CheckRef;
  // Open incidents of the environment; resolved ones and other environments are ignored.
  readonly openIncidents: readonly Incident[];
  // Alert rows of this check in the open incidents.
  readonly alerts: readonly ExistingAlert[];
  readonly dependency: DependencyInput;
  readonly maintenanceWindows: readonly MaintenanceWindow[];
  readonly newIncidentId: string;
  readonly params: OpenParams;
}

export type FailureOutcome =
  // The precondition of the insert is the unique index of one open incident per check and environment; a violation is a
  // conflict like any other (see Expect).
  | {
      readonly action: 'open';
      readonly incident: Incident;
      readonly events: readonly IncidentEventDraft[];
      readonly timers: readonly TimerCommand[];
      readonly alert: AlertUpsert;
      readonly notify: boolean;
    }
  // The check's own incident is still open.
  | { readonly action: 'update'; readonly change: IncidentChange; readonly alert: AlertUpsert; readonly notify: boolean }
  // The alert joins a dependency incident; `absorbed` is the change of the check's own incident, if there is one to silence.
  | {
      readonly action: 'group';
      readonly change: IncidentChange;
      readonly alert: AlertUpsert;
      readonly absorbed: IncidentChange | null;
      readonly notify: boolean;
    };

export function invalidOpenField(input: FailureContext): string | null {
  const { check, params: p } = input;
  return firstInvalid([
    ['check.serviceId', isId(check.serviceId)],
    ['check.severity', oneOf(check.severity, 'warning', 'critical')],
    ['newIncidentId', isId(input.newIncidentId)],
    ['alerts', input.alerts.every((a) => oneOf(a.wake, 'none', 'owed', 'done'))],
    ['dependency.kind', oneOf(input.dependency.kind, 'graph', 'resolved')],
    ['params.severityRaise', oneOf(p.severityRaise.mode, 'ignore', 'raise')],
    ['params.severityRaise', p.severityRaise.mode !== 'raise' || isBool(p.severityRaise.notifyImmediately)],
    ['params.escalationDelayMs', isNullOr(p.escalationDelayMs, isPositive)],
    ['params.ownVsGrouping', oneOf(p.ownVsGrouping, 'own_first', 'group_first_absorb_own', 'group_first_keep_own')],
    ['params.groupIntoMutedRoot', oneOf(p.groupIntoMutedRoot, 'group', 'open_own')],
    ['params.muteExistingDuringWindow', isBool(p.muteExistingDuringWindow)],
    ['params.groupThroughHealthyService', isBool(p.groupThroughHealthyService)],
  ]);
}

const READ: readonly ExpectKey[] = ['status', 'severity', 'maintenance', 'groupedInto'];
const READ_TO_NOTIFY: readonly ExpectKey[] = [...READ, 'escalationLevel', 'escalateAt', 'lastNotifiedAt'];

// null: the row of the check's own incident is corrupt, nothing can be decided.
export function decideFailure(input: FailureContext, roundAt: number): FailureOutcome | null {
  const { at, check, params } = input;
  const open = input.openIncidents.filter((i) => i.kind === 'check' && i.status !== 'resolved' && i.envId === check.envId);
  const own = open.find((i) => i.rootCheckId === check.id) ?? null;
  if (own !== null && !isValidIncident(own)) return null;
  const inWindow = (serviceId: string | null): boolean =>
    serviceId !== null && isSuppressedByMaintenance(input.maintenanceWindows, serviceId, at);
  const checkInWindow = inWindow(check.serviceId);
  const isMuted = (i: Incident, serviceId: string | null): boolean =>
    i.maintenance || (params.muteExistingDuringWindow && inWindow(serviceId));

  if (own === null || params.ownVsGrouping !== 'own_first') {
    const root = findRoot({
      serviceId: check.serviceId,
      ownId: own?.id ?? null,
      open,
      dependency: input.dependency,
      groupThroughHealthyService: params.groupThroughHealthyService,
      accepts: (r) =>
        !isMuted(r, r.rootServiceId) ||
        // A muted root must not silence an incident that already speaks for itself.
        ((checkInWindow || params.groupIntoMutedRoot === 'group') &&
          (own === null || own.groupedInto === r.id || isMuted(own, check.serviceId))),
    });
    if (root !== null) return group(input, root, own, checkInWindow || isMuted(root, root.rootServiceId));
  }
  if (own !== null) return updateOwn(input, own, isMuted(own, check.serviceId));
  return openNew(input, roundAt, checkInWindow);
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
    timers: readonly TimerCommand[];
    reason: string | null;
  },
): IncidentChange {
  const patch: IncidentPatch = { lastAlertAt: Math.max(target.lastAlertAt ?? at, at), ...extra.patch };
  if (raise.severity !== undefined) patch.severity = raise.severity;
  const reason = raise.notify ? 'severity_raised' : extra.reason;
  if (reason !== null) patch.lastNotifiedAt = at;
  return {
    incidentId: target.id,
    incident: { ...target, ...patch },
    patch,
    expect: expectOf(target, ...(reason === null ? READ : READ_TO_NOTIFY)),
    events: [...extra.events, ...raise.events, ...(reason === null ? [] : [notified(at, reason)])],
    timers: extra.timers,
  };
}

const notifies = (c: IncidentChange): boolean => c.patch.lastNotifiedAt !== undefined;

function alertRow(input: FailureContext, incidentId: string, wake: (before: AlertWake) => AlertWake): AlertUpsert {
  const row = input.alerts.find((a) => a.incidentId === incidentId && a.checkId === input.check.id);
  return {
    incidentId,
    checkId: input.check.id,
    at: input.at,
    isNew: row === undefined,
    expectWake: row?.wake ?? null,
    wake: wake(row?.wake ?? 'none'),
  };
}

function group(input: FailureContext, root: Incident, own: Incident | null, muted: boolean): FailureOutcome {
  const { at, check, params } = input;
  const raise = raiseSeverity(root, input, muted);
  // Judged before the raise: the people were woken for a warning, or somebody acknowledged something else.
  const quiet = root.severity === 'warning' || root.status === 'acknowledged';
  const ownAlreadyWoke = own !== null && own.severity === 'critical' && own.lastNotifiedAt !== null;
  const alert = alertRow(input, root.id, (before) => {
    if (check.severity !== 'critical' || before === 'done') return before;
    return muted && !ownAlreadyWoke ? 'owed' : 'done';
  });
  // Q-28: one notification per newly failed critical check in a quiet incident. The alert row remembers it, so neither the
  // next failing round nor a redelivery repeats it, and one that fell into a window is made up for after it.
  const wakes = alert.wake === 'done' && alert.expectWake !== 'done' && quiet && !ownAlreadyWoke;
  const change = touch(root, at, raise, {
    patch: {},
    events: alert.isNew
      ? [{ type: 'grouped', at, actorId: null, data: { checkId: check.id, serviceId: check.serviceId } }]
      : [],
    timers: [],
    reason: wakes ? 'critical_in_quiet_root' : null,
  });
  const absorbs = params.ownVsGrouping === 'group_first_absorb_own' && own !== null && own.groupedInto !== root.id;
  return { action: 'group', change, alert, absorbed: absorbs ? absorb(own, root, at) : null, notify: notifies(change) };
}

function absorb(own: Incident, root: Incident, at: number): IncidentChange {
  const patch: IncidentPatch = { groupedInto: root.id, escalateAt: null };
  return {
    incidentId: own.id,
    incident: { ...own, ...patch },
    patch,
    expect: expectOf(own, 'status', 'severity', 'escalateAt', 'groupedInto', 'lastNotifiedAt'),
    events: [{ type: 'note', at, actorId: null, data: { kind: 'absorbed', rootIncidentId: root.id } }],
    timers: [{ kind: 'cancel', incidentId: own.id, name: 'escalate' }],
  };
}

function updateOwn(input: FailureContext, own: Incident, muted: boolean): FailureOutcome {
  const { at, params } = input;
  const alert = alertRow(input, own.id, () => 'done');
  const raise = raiseSeverity(own, input, muted);
  // The dependency incident that spoke for this one is gone and the check still fails: the own incident speaks again. While a
  // window mutes it, it stays absorbed, so nothing is lost.
  const released = own.groupedInto !== null && !muted;
  const speaks = released && own.status === 'triggered';
  const escalateAt = speaks && params.escalationDelayMs !== null ? at + params.escalationDelayMs : null;
  const patch: IncidentPatch = {};
  if (released) patch.groupedInto = null;
  if (escalateAt !== null) patch.escalateAt = escalateAt;
  const change = touch(own, at, raise, {
    patch,
    events: released ? [{ type: 'note', at, actorId: null, data: { kind: 'released', rootIncidentId: own.groupedInto } }] : [],
    timers: escalateAt === null ? [] : [scheduleEscalation(own, escalateAt)],
    reason: speaks ? 'dependency_closed' : null,
  });
  return { action: 'update', change, alert, notify: notifies(change) };
}

// BUSINESS_LOGIC 4, opening, 4 and 5.
function openNew(input: FailureContext, roundAt: number, muted: boolean): FailureOutcome {
  const { at, check, params } = input;
  const escalateAt = !muted && params.escalationDelayMs !== null ? at + params.escalationDelayMs : null;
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
    lastNotifiedAt: muted ? null : at,
    lastAlertAt: at,
    escalateAt,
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
    timers: escalateAt === null ? [] : [scheduleEscalation(incident, escalateAt)],
    alert: { incidentId: incident.id, checkId: check.id, at, isNew: true, expectWake: null, wake: 'done' },
    notify: !muted,
  };
}
