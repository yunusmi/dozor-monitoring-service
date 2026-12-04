// Test fixtures and a tiny in-memory store that applies decisions the way the contract demands: one transaction, every
// precondition checked, a conflict rolls everything back. Not part of the public API (index.ts does not export it).
import { escalate } from './escalation.ts';
import type { EscalateInput, EscalateParams, EscalateResult, EscalationStep, EscalationTrigger } from './escalation.ts';
import type { FlapParams } from './flapping.ts';
import { acknowledge, resolve } from './fsm.ts';
import { decideMaintenanceLift } from './maintenance.ts';
import type { LiftParams, MaintenanceWindow, MuteScope } from './maintenance.ts';
import { decideRepeatNotification } from './notify.ts';
import type { RepeatInput, RepeatParams } from './notify.ts';
import type { AlertUpsert, AlertWake, CheckRef } from './opening.ts';
import type { ExpectedLocation, LocationResult, QuorumParams, Round, RunOutcome } from './quorum.ts';
import { decideRound } from './round.ts';
import type { CursorUpdate, RoundDecision, RoundInput, RoundParams } from './round.ts';
import type { EscalationGap, ExpectKey, Incident, IncidentChange, IncidentEventDraft, TimerCommand } from './types.ts';

export function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: 'inc-1',
    kind: 'check',
    envId: 'prod',
    rootCheckId: 'chk-1',
    rootServiceId: 'svc-1',
    agentId: null,
    severity: 'critical',
    status: 'triggered',
    startedAt: 1_000_000,
    ackedAt: null,
    ackedBy: null,
    resolvedAt: null,
    escalated: false,
    escalationLevel: 0,
    planBase: 0,
    lastNotifiedAt: 1_000_000,
    lastStepAt: 1_000_000,
    lastAlertAt: 1_000_000,
    escalateAt: null,
    escalationWaits: null,
    maintenance: false,
    groupedInto: null,
    openedRoundAt: 1_000_000,
    closedRoundAt: null,
    ...over,
  };
}

export const quorumParams = (over: Partial<QuorumParams> = {}): QuorumParams => ({
  minLocations: 2,
  underProvisioned: 'block',
  agentWithClouds: 'confirms_alone',
  whenSilent: 'too_few_or_could_confirm',
  ...over,
});

export const flapParams = (over: Partial<FlapParams> = {}): FlapParams => ({ n: 2, m: 3, window: 'lastM', ...over });

export const roundParams = (over: Partial<RoundParams> = {}): RoundParams => ({
  severityRaise: { mode: 'ignore' },
  ownVsGrouping: 'own_first',
  groupIntoMutedRoot: 'group',
  muteExistingDuringWindow: true,
  groupThroughHealthyService: true,
  unconfirmedCountsAs: 'ok',
  windowAfterClose: 'keep',
  recoveryForMaintenance: false,
  ackOnResolve: 'leave_null',
  ...over,
});

export const escalateParams = (over: Partial<EscalateParams> = {}): EscalateParams => ({
  muteExistingDuringWindow: true,
  onWindowEnd: 'lift_and_notify',
  whileDeletedCheck: 'keep',
  whileNoData: 'keep',
  recheckMs: 30_000,
  manualWhenAcknowledged: 'refuse',
  manualWhileMuted: 'refuse',
  ...over,
});

export const repeatParams = (over: Partial<RepeatParams> = {}): RepeatParams => ({
  cooldownMs: { warning: 900_000, critical: 300_000 },
  repeatWhenAcknowledged: false,
  muteExistingDuringWindow: true,
  repeatsForDeletedCheck: 'keep',
  repeatsWhileNoData: 'keep',
  ...over,
});

export const scope = (windows: readonly MaintenanceWindow[] = [], ...serviceIds: string[]): MuteScope => ({
  windows,
  serviceIds: serviceIds.length > 0 ? serviceIds : ['svc-1'],
  suppressWhen: 'all_services',
});

export const window = (startsAt: number, endsAt: number, ...serviceIds: string[]): MaintenanceWindow => ({
  startsAt,
  endsAt,
  serviceIds: serviceIds.length > 0 ? serviceIds : ['svc-1'],
  suppressAlerts: true,
});

export const escalateInput = (over: Partial<EscalateInput> = {}): EscalateInput => ({
  at: 1_300_000,
  trigger: { kind: 'timer' },
  step: { index: 1, afterMs: 300_000, gapMs: 600_000 },
  mute: scope(),
  root: null,
  checkDeleted: false,
  checkNoData: false,
  params: escalateParams(),
  ...over,
});

export const repeatInput = (over: Partial<RepeatInput> = {}): RepeatInput => ({
  at: 2_000_000,
  mute: scope(),
  root: null,
  checkDeleted: false,
  checkNoData: false,
  params: repeatParams(),
  ...over,
});

const outcomeOf = (c: string): RunOutcome => (c === 'F' ? 'fail' : c === '.' ? 'ok' : 'no_data');

export const cloud = (location: string): ExpectedLocation => ({ location, source: 'cloud', offline: false });
export const agent = (location: string, offline = false): ExpectedLocation => ({ location, source: 'agent', offline });

// One round: upper case spec per cloud location ("F" fail, "." ok, "x" reported no_data, "?" did not report), then the same
// per agent after "|", where "o" is an agent that is offline (its failing report does not count).
export function round(at: number, spec: string, deadlineAt = at + 10_000): Round {
  const [clouds = '', agents = ''] = spec.split('|');
  const expected: ExpectedLocation[] = [
    ...[...clouds].map((_, i) => cloud(`l${i}`)),
    ...[...agents].map((c, i) => agent(`agent:a${i}`, c === 'o')),
  ];
  const marks = [...clouds, ...agents];
  const results: LocationResult[] = expected.flatMap((e, i) =>
    marks[i] === '?' ? [] : [{ location: e.location, outcome: outcomeOf(marks[i] === 'o' ? 'F' : (marks[i] ?? 'x')) }],
  );
  return { at, deadlineAt, expected, results, verdict: null };
}

// A sequence of rounds in which all three cloud locations agree: F fail, "." ok, x no_data. Round i is at start + i * 1000.
export const seq = (spec: string, start = 1000): Round[] => [...spec].map((c, i) => round(start + i * 1000, c.repeat(3)));

export const check = (over: Partial<CheckRef> = {}): CheckRef => ({
  id: 'chk-1',
  serviceId: 'svc-1',
  envId: 'prod',
  severity: 'critical',
  ...over,
});

// Deterministic pseudo-random numbers (mulberry32).
export function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface Sent {
  readonly at: number;
  readonly incidentId: string;
  readonly reason: string;
}

// The rows written by one decision.
export interface Tx {
  readonly insert?: Incident;
  readonly changes?: readonly IncidentChange[];
  readonly alert?: AlertUpsert;
  readonly cursor?: CursorUpdate;
  readonly events?: readonly IncidentEventDraft[];
  readonly timers?: readonly TimerCommand[];
  readonly sent?: readonly Sent[];
}

const keysOf = (c: IncidentChange): ExpectKey[] =>
  (['status', 'severity', 'escalationLevel', 'escalateAt', 'lastNotifiedAt', 'maintenance', 'groupedInto'] as const).filter(
    (k) => k in c.expect,
  );

export class Store {
  readonly incidents = new Map<string, Incident>();
  readonly alerts = new Map<string, AlertWake>();
  readonly cursors = new Map<string, number>();
  readonly closedRounds = new Map<string, number>();
  readonly timers = new Map<string, { at: number; index: number }>();
  readonly sent: Sent[] = [];
  readonly events: (IncidentEventDraft & { readonly incidentId: string })[] = [];

  constructor(initial: readonly Incident[] = []) {
    for (const i of initial) this.put(i);
  }

  // A row as it is in the database, its timer included.
  put(i: Incident): void {
    this.incidents.set(i.id, i);
    if (i.escalateAt !== null) this.timers.set(i.id, { at: i.escalateAt, index: i.escalationLevel + 1 });
  }

  get(id: string): Incident {
    const i = this.incidents.get(id);
    if (i === undefined) throw new Error(`no incident ${id}`);
    return i;
  }

  open(): Incident[] {
    return [...this.incidents.values()].filter((i) => i.status !== 'resolved');
  }

  // false = conflict, nothing is written.
  commit(tx: Tx): boolean {
    const changes = tx.changes ?? [];
    for (const c of changes) {
      const row = this.get(c.incidentId);
      if (!keysOf(c).every((k) => row[k] === c.expect[k])) return false;
    }
    const key = tx.alert === undefined ? '' : `${tx.alert.incidentId}/${tx.alert.checkId}`;
    if (tx.alert !== undefined && (this.alerts.get(key) ?? null) !== tx.alert.expectWake) return false;
    const { cursor, insert } = tx;
    const cursorKey = cursor === undefined ? '' : `${cursor.checkId}/${cursor.envId}`;
    if (cursor !== undefined && (this.cursors.get(cursorKey) ?? null) !== cursor.expect) return false;
    if (
      insert !== undefined &&
      this.open().some((i) => i.kind === insert.kind && i.rootCheckId === insert.rootCheckId && i.envId === insert.envId)
    ) {
      return false;
    }
    for (const c of changes) {
      const next = { ...this.get(c.incidentId), ...c.patch };
      this.incidents.set(c.incidentId, next);
      if (c.patch.closedRoundAt != null) this.closedRounds.set(`${next.rootCheckId}/${next.envId}`, c.patch.closedRoundAt);
      this.run(c.timers);
      this.events.push(...c.events.map((e) => ({ ...e, incidentId: c.incidentId })));
    }
    if (insert !== undefined) {
      this.incidents.set(insert.id, insert);
      this.run(tx.timers ?? []);
      this.events.push(...(tx.events ?? []).map((e) => ({ ...e, incidentId: insert.id })));
    }
    if (tx.alert !== undefined) this.alerts.set(key, tx.alert.wake);
    if (cursor !== undefined) this.cursors.set(cursorKey, cursor.set);
    this.sent.push(...(tx.sent ?? []));
    return true;
  }

  private run(timers: readonly TimerCommand[]): void {
    for (const t of timers) {
      if (t.kind === 'schedule') this.timers.set(t.incidentId, { at: t.at, index: t.index });
      else this.timers.delete(t.incidentId);
    }
  }

  // Invariants of the store after any sequence of decisions.
  problems(): string[] {
    const out: string[] = [];
    for (const i of this.incidents.values()) {
      const t = this.timers.get(i.id) ?? null;
      if ((t?.at ?? null) !== i.escalateAt) out.push(`${i.id}: timer ${t?.at} and escalateAt ${i.escalateAt} differ`);
      if (t !== null && t.index !== i.escalationLevel + 1) out.push(`${i.id}: timer for step ${t.index} at ${i.escalationLevel}`);
      if (i.status !== 'triggered' && i.escalateAt !== null) out.push(`${i.id}: a timer on a ${i.status} incident`);
    }
    const keys = this.open().map((i) => `${i.kind}/${i.rootCheckId}/${i.agentId}/${i.envId}`);
    if (new Set(keys).size !== keys.length) out.push('two open incidents of one check');
    return out;
  }
}

const reasonOf = (events: readonly IncidentEventDraft[]): string[] =>
  events.filter((e) => e.type === 'notified').map((e) => String(e.data['reason']));

// What the caller writes for a decision of a round.
export function txOfRound(d: RoundDecision, at: number): Tx | null {
  if (d.status !== 'decided') return null;
  const { outcome: o, cursor } = d;
  const sentFor = (incidentId: string, events: readonly IncidentEventDraft[]): Sent[] =>
    reasonOf(events).map((reason) => ({ at, incidentId, reason }));
  switch (o.action) {
    case 'none':
      return { cursor };
    case 'close':
      return {
        cursor,
        changes: o.closed,
        sent: o.closed.filter((c) => c.notifyRecovery).map((c) => ({ at, incidentId: c.incidentId, reason: 'recovery' })),
      };
    case 'open':
      return {
        cursor,
        insert: o.incident,
        alert: o.alert,
        events: o.events,
        timers: o.timers,
        sent: sentFor(o.incident.id, o.events),
      };
    case 'update':
      return { cursor, alert: o.alert, changes: [o.change], sent: sentFor(o.change.incidentId, o.change.events) };
    case 'group': {
      const changes = o.own === null ? [o.change] : [o.change, o.own];
      return { cursor, alert: o.alert, changes, sent: sentFor(o.change.incidentId, o.change.events) };
    }
  }
}

const txOfChange = (c: IncidentChange, at: number): Tx => ({
  changes: [c],
  sent: reasonOf(c.events).map((reason) => ({ at, incidentId: c.incidentId, reason })),
});

// null: the decision writes nothing.
export function txOfEscalation(r: EscalateResult, at: number): Tx | null {
  if (r.kind === 'changed') return txOfChange(r, at);
  return r.kind === 'rearm' || r.kind === 'stop' ? { changes: [r] } : null;
}

export interface WorldConfig {
  readonly checks: readonly CheckRef[];
  readonly params?: Partial<RoundParams>;
  readonly quorum?: Partial<QuorumParams>;
  readonly flap?: Partial<FlapParams>;
  readonly repeat?: Partial<RepeatParams>;
  readonly escalate?: Partial<EscalateParams>;
  readonly lift?: Partial<LiftParams>;
  readonly windows?: readonly MaintenanceWindow[];
  readonly dependsOn?: ReadonlyMap<string, readonly string[]>;
  // Gaps after the steps 0, 1, ... of the plan; the plan has gaps.length + 1 steps.
  readonly gapsMs?: readonly number[];
}

// A worker around the decisions: rounds, repeats, lifts and timers, with "conflict means reload and decide again".
export class World {
  readonly store = new Store();
  readonly config: WorldConfig;
  readonly history = new Map<string, Round[]>();
  readonly gaps: readonly number[];
  private nextId = 1;

  constructor(config: WorldConfig) {
    this.config = config;
    this.gaps = config.gapsMs ?? [];
  }

  private checkOf(id: string): CheckRef {
    const found = this.config.checks.find((c) => c.id === id);
    if (found === undefined) throw new Error(`no check ${id}`);
    return found;
  }

  private gapAfter(index: number): number | null {
    return this.gaps[index] ?? null;
  }

  // The wait after step `index` as the caller passes it at an opening or a lift.
  gapOf(index: number): EscalationGap {
    const ms = this.gapAfter(index);
    return this.gaps.length === 0 ? { kind: 'none' } : ms === null ? { kind: 'none' } : { kind: 'gap', ms };
  }

  // The incident `i` is absorbed into, as the caller loads it.
  rootOf(i: Incident): Incident | null {
    return i.groupedInto === null ? null : (this.store.incidents.get(i.groupedInto) ?? null);
  }

  private muteOf(i: Incident): MuteScope {
    return {
      windows: this.config.windows ?? [],
      serviceIds: i.rootServiceId === null ? [] : [i.rootServiceId],
      suppressWhen: 'all_services',
    };
  }

  roundInput(checkId: string, rounds: readonly Round[], at: number, over: Partial<RoundInput> = {}): RoundInput {
    const c = this.checkOf(checkId);
    const key = `${c.id}/${c.envId}`;
    return {
      at,
      check: c,
      rounds,
      quorum: quorumParams(this.config.quorum),
      flap: flapParams(this.config.flap),
      cursor: {
        lastRoundAt: this.store.cursors.get(key) ?? null,
        closedRoundAt: this.store.closedRounds.get(key) ?? null,
      },
      openIncidents: this.store.open(),
      alerts: [...this.store.alerts].map(([k, wake]) => {
        const [incidentId = '', checkIdOfRow = ''] = k.split('/');
        return { incidentId, checkId: checkIdOfRow, wake };
      }),
      dependency: { kind: 'graph', dependsOn: this.config.dependsOn ?? new Map() },
      maintenanceWindows: this.config.windows ?? [],
      newIncidentId: `inc-${this.nextId}`,
      escalation: this.gapOf(0),
      params: roundParams(this.config.params),
      ...over,
    };
  }

  // A round of a check arrives at `at`; returns what was decided.
  onRound(checkId: string, r: Round, at: number): RoundDecision {
    const before = this.history.get(checkId) ?? [];
    if (!before.some((x) => x.at === r.at)) this.history.set(checkId, [...before, r].sort((a, b) => a.at - b.at).slice(-20));
    const upTo = (this.history.get(checkId) ?? []).filter((x) => x.at <= r.at);
    for (;;) {
      const d = decideRound(this.roundInput(checkId, upTo, at));
      const tx = txOfRound(d, at);
      if (tx === null) return d;
      if (!this.store.commit(tx)) continue;
      if (tx.insert !== undefined) this.nextId += 1;
      // The verdict is stored with the round, in the same transaction as the cursor.
      if (d.status === 'decided') {
        const list = this.history.get(checkId) ?? [];
        this.history.set(
          checkId,
          list.map((x) => (x.at === r.at ? { ...x, verdict: d.cursor.verdict } : x)),
        );
      }
      if (d.status === 'decided' && d.judged.verdict === 'fail') this.afterFailure(checkId, at);
      return d;
    }
  }

  // Lift and repeat of the incidents the failing check feeds: its own and the one it is grouped into.
  private afterFailure(checkId: string, at: number): void {
    for (const { id } of this.store.open()) {
      const own = this.store.get(id).rootCheckId === checkId;
      if (own) {
        const lift = decideMaintenanceLift({
          at,
          incident: this.store.get(id),
          stillFailing: true,
          mute: this.muteOf(this.store.get(id)),
          escalation: this.gapOf(0),
          params: { onWindowEnd: 'lift_and_notify', ...this.config.lift },
        });
        if (lift.kind === 'changed') this.store.commit(txOfChange(lift, at));
      }
      if (own || this.store.alerts.has(`${id}/${checkId}`)) this.repeat(id, at);
    }
  }

  repeat(id: string, at: number): void {
    const i = this.store.get(id);
    const d = decideRepeatNotification(
      i,
      repeatInput({ at, mute: this.muteOf(i), root: this.rootOf(i), params: repeatParams(this.config.repeat) }),
    );
    if (d.status === 'notify') this.store.commit(txOfChange(d.change, at));
  }

  escalate(id: string, at: number, trigger: EscalationTrigger = { kind: 'timer' }): EscalateResult {
    const i = this.store.get(id);
    const index = i.escalationLevel + 1;
    // The plan as lookupStep sees it: positions count from planBase, and a manual trigger restarts a finished plan.
    const lookup = (base: number): EscalationStep | null => {
      const pos = index - base;
      return pos <= this.gaps.length ? { index, afterMs: pos === 0 ? 0 : this.gaps[pos - 1] ?? 0, gapMs: this.gaps[pos] ?? null } : null;
    };
    let step = lookup(i.planBase);
    const restart = trigger.kind === 'manual' && step === null;
    if (restart) step = lookup(index);
    const params = escalateParams(this.config.escalate);
    const r = escalate(i, escalateInput({ at, trigger, step, restart, mute: this.muteOf(i), root: this.rootOf(i), params }));
    const tx = txOfEscalation(r, at);
    if (tx !== null) this.store.commit(tx);
    return r;
  }

  fireTimers(at: number): void {
    for (const [id, t] of [...this.store.timers]) if (t.at <= at) this.escalate(id, at);
  }

  ack(id: string, at: number): void {
    const r = acknowledge(this.store.get(id), { at, actorId: 'u1' });
    if (r.kind === 'changed') this.store.commit(txOfChange(r, at));
  }

  resolveManually(id: string, at: number): void {
    const i = this.store.get(id);
    const roundAt = this.store.cursors.get(`${i.rootCheckId}/${i.envId}`) ?? null;
    const r = resolve(i, { at, actorId: 'u1', reason: 'manual', ackOnResolve: 'leave_null', roundAt });
    if (r.kind === 'changed') this.store.commit(txOfChange(r, at));
  }

  reasons(id?: string): string[] {
    return this.store.sent.filter((s) => id === undefined || s.incidentId === id).map((s) => s.reason);
  }

  count(reason: string, id?: string): number {
    return this.reasons(id).filter((r) => r === reason).length;
  }
}
