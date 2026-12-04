// The incident engine (T-050): stored results -> rounds -> incidents, in the transaction of the result writer (or of the round sweep),
// with the events, the alert rows and the outbox rows of every decision. All rules are core/incidents; this file loads their input,
// applies their output and adds nothing of its own except the place rule of an opening (access.ts).
//
// Per stored result:
//  1. The round of the result is created if it is new (rounds.ts says why here).
//  2. Every undecided round of the check in the environment, oldest first, is given to decideRound until one is pending: the last
//     result of a round decides it at once, a silent location is waited for until the deadline (then the sweep decides it).
//  3. A decided round: the cursor moves by compare-and-set, the verdict is stored once, the outcome is applied as conditional updates
//     (core Expect), each with its events and one outbox row per "notified" event (notifications.ts). Closing happens here, in the
//     database, on the first round that does not confirm the failure (Q-43).
//  4. After a round that confirms a failure: the maintenance label of the own incident may be lifted, and the incidents the check feeds
//     may send their repeat (core decideMaintenanceLift, decideRepeatNotification).
// Any conflict (zero rows, the unique open incident, a deadlock) rolls the whole transaction back and the caller runs it again.
import {
  decideMaintenanceLift,
  decideRepeatNotification,
  decideRound,
  type Incident,
  type IncidentChange,
  judgeRound,
  MAX_ROUNDS,
  type MaintenanceWindow,
  type MuteScope,
  type RoundDecision,
} from '@dozor/core/incidents';
import { uuidv7 } from '@dozor/database/client';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { openingRefusal } from './access.ts';
import { notificationsOf, recoveryOf } from './notifications.ts';
import { chooseBinding, gapAfterStepZero, NO_POLICY, type OpeningPolicy, openingPolicy } from './policy.ts';
import { type EngineParams, INTERIM_ENGINE_PARAMS } from './params.ts';
import { agentOf, expectedLocations, roundDeadline, trimHistory } from './rounds.ts';
import { type CheckRow, IncidentStore, type Query } from './store.ts';

export interface EngineOptions {
  readonly params?: EngineParams;
  readonly logger?: Logger;
  readonly newId?: () => string;
  /** Rounds read back for the flapping window at most (core needs max(flap_n, flap_m) that are not blind). */
  readonly historyLimit?: number;
  /** Undecided rounds of one check and environment decided in one transaction at most. */
  readonly settleLimit?: number;
}

/** What one call did (for logs and tests). */
export interface EngineReport {
  decided: number;
  opened: number;
  changed: number;
  closed: number;
  messages: number;
}

const emptyReport = (): EngineReport => ({ decided: 0, opened: 0, changed: 0, closed: 0, messages: 0 });

const TITLE_MAX = 300;

export class IncidentEngine {
  readonly #params: EngineParams;
  readonly #logger: Logger;
  readonly #newId: () => string;
  readonly #historyLimit: number;
  readonly #settleLimit: number;

  constructor(options: EngineOptions = {}) {
    this.#params = options.params ?? INTERIM_ENGINE_PARAMS;
    this.#logger = options.logger ?? silentLogger;
    this.#newId = options.newId ?? (() => uuidv7());
    this.#historyLimit = Math.min(options.historyLimit ?? 200, MAX_ROUNDS);
    this.#settleLimit = options.settleLimit ?? 20;
  }

  /**
   * After a result of (check, env, round) was stored in this transaction. The caller holds the due row of the check (lockCheckDue), so
   * results of the same check are handled one after another and the last result of a round sees all the others.
   */
  async afterResult(
    scope: { readonly query: Query; readonly orgId: string },
    result: { readonly checkId: string; readonly envId: string; readonly roundAt: number },
    now: number,
  ): Promise<EngineReport> {
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    if (!(await store.shareCompany())) return emptyReport();
    const check = await store.check(result.checkId);
    if (check === null) return emptyReport();
    const cursor = await store.cursor(check.id, result.envId);
    // A round older than the newest decided one is never created: it could not be decided any more (core: stale).
    if (cursor.lastRoundAt === null || result.roundAt > cursor.lastRoundAt) {
      const agents = check.runFrom.map(agentOf).filter((id): id is string => id !== null);
      const expected = expectedLocations(check.runFrom, await store.offlineAgents(agents));
      if (expected.length > 0) {
        const deadline = roundDeadline(result.roundAt, check.intervalS, check.timeoutMs, this.#params.roundSlackMs);
        await store.createRound(check.id, result.envId, result.roundAt, deadline, expected);
      }
    }
    return this.#settle(store, check, result.envId, now);
  }

  /** Decides what can be decided of one check in one environment (the round sweep, after a deadline). Caller holds the due row. */
  async settle(scope: { readonly query: Query; readonly orgId: string }, checkId: string, envId: string, now: number): Promise<EngineReport> {
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    if (!(await store.shareCompany())) return emptyReport();
    const check = await store.check(checkId);
    return check === null ? emptyReport() : this.#settle(store, check, envId, now);
  }

  async #settle(store: IncidentStore, check: CheckRow, envId: string, now: number): Promise<EngineReport> {
    const report = emptyReport();
    for (const round of await store.undecided(check.id, envId, this.#settleLimit)) {
      const status = await this.#decideOne(store, check, envId, round, now, report);
      if (status === 'pending' || status === 'invalid') break;
    }
    return report;
  }

  async #decideOne(
    store: IncidentStore,
    check: CheckRow,
    envId: string,
    target: { readonly at: number; readonly deadlineAt: number },
    now: number,
    report: EngineReport,
  ): Promise<RoundDecision['status']> {
    const p = this.#params;
    const quorum = { ...p.quorum, minLocations: check.minLocations };
    const cursor = await store.cursor(check.id, envId);
    if (cursor.lastRoundAt !== null && target.at <= cursor.lastRoundAt) {
      // A round left undecided behind the cursor (a newer one was decided while it waited). Once its deadline has passed it is judged
      // as it stands, as the window of the newer rounds already counted it, so it keeps that place and the sweep stops finding it.
      if (now >= target.deadlineAt) {
        const round = (await store.history(check.id, envId, target.at, 1))[0];
        const judged = round === undefined || round.at !== target.at ? null : judgeRound(round, now, quorum);
        if (judged?.status === 'judged') await store.storeVerdict(check.id, envId, target.at, judged.verdict);
      }
      return 'stale';
    }

    const flap = { n: check.flapN, m: check.flapM, window: p.flapWindow };
    const history = trimHistory(
      await store.history(check.id, envId, target.at, this.#historyLimit),
      Math.max(flap.n, flap.m),
      this.#historyLimit,
    );
    const open = await store.openIncidents(envId);
    const own = open.find((i) => i.kind === 'check' && i.rootCheckId === check.id) ?? null;
    const alerts = await store.alerts(
      check.id,
      open.map((i) => i.id),
    );
    const windows = await store.windows(now);
    // Without another open check incident in the environment there is nothing to group into: the graph is not read.
    const others = open.some((i) => i.kind === 'check' && i.id !== own?.id);
    const input = {
      at: now,
      check: { id: check.id, serviceId: check.serviceId, envId, severity: check.severity },
      rounds: history,
      quorum,
      flap,
      cursor,
      openIncidents: open,
      alerts,
      dependency: { kind: 'graph' as const, dependsOn: others ? await store.dependsOn() : new Map<string, string[]>() },
      maintenanceWindows: windows,
      newIncidentId: this.#newId(),
      params: p.round,
    };
    // The wait after step 0: an open incident of the check keeps its copy of the policy (Q-56), a new one copies the policy it is bound
    // to. That policy is looked up only when the round really opens (decideRound is pure: the second call decides the same, with the
    // timer armed by the real wait), so a healthy round reads no policy.
    let opening = NO_POLICY;
    let decision = decideRound({ ...input, escalation: own === null ? NO_POLICY.gap : await this.#gapOf(store, own) });
    if (own === null && decision.status === 'decided' && decision.outcome.action === 'open') {
      opening = await this.#openingPolicy(store, check);
      decision = decideRound({ ...input, escalation: opening.gap });
    }
    const where = { orgId: store.orgId, checkId: check.id, envId };
    switch (decision.status) {
      case 'invalid':
        // The check is not monitored until the input is fixed (core round.ts): a person must hear of it. Logged at error level;
        // paging the admins of the company needs a message kind of the notifier (T-052), see the README of this directory.
        this.#logger.error('incident.round_invalid', new Error('round input is invalid'), { ...where, field: decision.field });
        return 'invalid';
      case 'stale':
      case 'pending':
        return decision.status;
      case 'decided':
        break;
    }
    report.decided += 1;
    const { cursor: move, outcome } = decision;
    await store.moveCursor(move.checkId, move.envId, move.expect, move.set);
    await store.storeVerdict(move.checkId, move.envId, move.set, move.verdict);
    if (decision.warnings.length > 0) this.#logger.warn('incident.round_warnings', { ...where, warnings: decision.warnings });
    if (decision.judged.misconfigured) this.#logger.warn('incident.quorum_misconfigured', { ...where, required: decision.judged.required });

    switch (outcome.action) {
      case 'none':
        break;
      case 'close': {
        for (const closure of [...outcome.closed].sort(byIncident)) {
          await store.applyChange(closure);
          const recovery = recoveryOf(closure, closure.incident.envId, closure.incident.severity);
          if (recovery !== null) await this.#send(store, [recovery], report);
          report.closed += 1;
        }
        if (outcome.corruptIncidentIds.length > 0) {
          this.#logger.error('incident.corrupt_rows', new Error('open incidents cannot be closed'), {
            ...where,
            incidentIds: outcome.corruptIncidentIds,
          });
        }
        break;
      }
      case 'open': {
        const refusal = openingRefusal(await store.envPlace(envId, check.serviceId));
        if (refusal !== null) {
          this.#logger.warn('incident.open_refused', { ...where, reason: refusal });
          break;
        }
        if (opening.problem !== null) this.#logger.warn('incident.policy_unusable', { ...where, problem: opening.problem });
        await store.insertIncident({ incident: outcome.incident, title: titleOf(check), policy: opening });
        await store.appendEvents(outcome.incident.id, outcome.events);
        await store.upsertAlert(outcome.alert);
        await this.#send(store, notificationsOf(about(outcome.incident, outcome.events), this.#unknownReason), report);
        report.opened += 1;
        break;
      }
      case 'update':
        await this.#apply(store, outcome.change, report);
        await store.upsertAlert(outcome.alert);
        break;
      case 'group': {
        // The root change and the own change each send by their own events: a first_notice of a released own incident goes to its
        // step-0 audience even when the root sends nothing.
        const changes = outcome.own === null ? [outcome.change] : [outcome.change, outcome.own];
        for (const change of changes.sort(byIncident)) await this.#apply(store, change, report);
        await store.upsertAlert(outcome.alert);
        break;
      }
    }
    if (decision.judged.verdict === 'fail') await this.#afterFailure(store, check, envId, now, windows, report);
    return 'decided';
  }

  /** Lift of the own incident's label, then the repeats of every incident the failing check feeds. */
  async #afterFailure(
    store: IncidentStore,
    check: CheckRow,
    envId: string,
    now: number,
    windows: readonly MaintenanceWindow[],
    report: EngineReport,
  ): Promise<void> {
    const p = this.#params;
    const mute = (i: Incident): MuteScope => ({
      windows,
      serviceIds: i.rootServiceId === null ? [] : [i.rootServiceId],
      suppressWhen: p.suppressWhen,
    });
    const where = { orgId: store.orgId, checkId: check.id, envId };
    for (const fed of await store.fedBy(check.id, envId)) {
      let incident = fed;
      if (incident.rootCheckId === check.id && incident.kind === 'check' && incident.maintenance) {
        const lift = decideMaintenanceLift({
          at: now,
          incident,
          stillFailing: true,
          mute: mute(incident),
          escalation: await this.#gapOf(store, incident),
          params: p.lift,
        });
        if (lift.kind === 'changed') {
          await this.#apply(store, lift, report);
          incident = lift.incident;
          if (lift.warnings.length > 0) this.#logger.warn('incident.lift_warnings', { ...where, warnings: lift.warnings });
        } else if (lift.kind === 'error') {
          this.#logger.error('incident.lift_invalid', new Error('lift input is invalid'), { ...where, field: lift.error.field });
        }
      }
      const root = incident.groupedInto === null ? null : await store.incident(incident.groupedInto);
      const repeat = decideRepeatNotification(incident, {
        at: now,
        mute: mute(incident),
        root,
        checkDeleted: false,
        checkNoData: false,
        params: p.repeat,
      });
      if (repeat.status === 'invalid') {
        this.#logger.error('incident.repeat_invalid', new Error('repeat input is invalid'), { ...where, field: repeat.field });
        continue;
      }
      if (repeat.warnings.length > 0) this.#logger.warn('incident.repeat_warnings', { ...where, warnings: repeat.warnings });
      if (repeat.status === 'notify') await this.#apply(store, repeat.change, report);
    }
  }

  /** One change: its conditional update and events, then one outbox row per "notified" event, by its reason. */
  async #apply(store: IncidentStore, change: IncidentChange, report: EngineReport): Promise<void> {
    await store.applyChange(change);
    report.changed += 1;
    await this.#send(store, notificationsOf(about(change.incident, change.events), this.#unknownReason), report);
  }

  async #send(store: IncidentStore, payloads: Parameters<IncidentStore['notify']>[0], report: EngineReport): Promise<void> {
    await store.notify(payloads);
    report.messages += payloads.length;
  }

  readonly #unknownReason = (reason: string): void => {
    this.#logger.warn('incident.unknown_notify_reason', { reason });
  };

  async #openingPolicy(store: IncidentStore, check: CheckRow): Promise<OpeningPolicy> {
    const policyId = chooseBinding(await store.bindings(), {
      serviceId: check.serviceId,
      checkKind: check.kind,
      severity: check.severity,
    });
    return policyId === null ? NO_POLICY : openingPolicy(await store.policy(policyId));
  }

  /** The wait after step 0 in the copy of an existing incident (a release or a lift arms its timer with it). */
  async #gapOf(store: IncidentStore, incident: Incident) {
    const copy = await store.policyCopy(incident.id);
    return copy === null ? { kind: 'unknown' as const } : gapAfterStepZero(copy.snapshot, incident.planBase, copy.policyId);
  }
}

const byIncident = (a: { readonly incidentId: string }, b: { readonly incidentId: string }): number =>
  a.incidentId < b.incidentId ? -1 : a.incidentId > b.incidentId ? 1 : 0;

const about = (incident: Incident, events: IncidentChange['events']) => ({
  incidentId: incident.id,
  envId: incident.envId,
  severity: incident.severity,
  events,
});

/** The title of a check incident: the service and the kind of the check (a check has no name of its own). */
export function titleOf(check: Pick<CheckRow, 'serviceName' | 'kind'>): string {
  return [...`${check.serviceName} · ${check.kind}`].slice(0, TITLE_MAX).join('');
}
