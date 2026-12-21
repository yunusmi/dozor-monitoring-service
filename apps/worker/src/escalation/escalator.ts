// One escalation decision of one incident, in the transaction of the caller (the timer sweep, or a person's action): the row is locked,
// the step is looked up in the copy of the policy the incident opened with (Q-56 A, core/oncall lookupStep), core/incidents `escalate`
// decides, and the result is applied as ONE conditional UPDATE with its events and its outbox rows (core escalation.ts, contract
// item 8). All rules are core's; this file loads their input and writes their output.
//
// - The timer IS the column incidents.escalate_at: arming, moving and cancelling a timer are values of that column in the same UPDATE
//   (core TimerCommand only says what the column becomes, see timerProblem). There is no delayed message anywhere: an ack, which clears
//   the column in its own UPDATE, cancels every timer in the same transaction as the status.
// - `escalated`, the level and last_notified_at are written by the UPDATE before the outbox row is inserted, and the notifier only sees
//   committed outbox rows: the flag is always set before anything is sent (BUSINESS_LOGIC 4).
// - A conflict (zero rows, a deadlock) throws EngineConflict: the caller rolls back and runs the whole transaction again.
import {
  brokenColumn,
  escalate,
  type EscalateInput,
  type EscalateNoChange,
  type EscalationSends,
  type EscalationStep,
  type Incident,
  type IncidentChange,
  type IncidentEventDraft,
  type RearmReason,
  SPEAKING,
} from '@dozor/core/incidents';
import { lookupStep, OnCallError } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { notificationsOf } from '../incidents/notifications.ts';
import { realtimeAt } from '../incidents/realtime.ts';
import { IncidentStore, type Query } from '../incidents/store.ts';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { writeRealtimeHints } from '../notifier/realtime/write.ts';
import { type EscalationParams, escalationParamsProblem } from './params.ts';
import { adminsPayload, checkState, insertOutbox, invalidNoted, INVALID_REASON, lockIncident } from './store.ts';

export interface EscalationScope {
  readonly query: Query;
  readonly orgId: string;
}

export interface EscalatorOptions {
  /** No default: every value is an answer to a product question (params.ts INTERIM_ESCALATION_PARAMS until they are answered). */
  readonly params: EscalationParams;
  readonly logger?: Logger;
  readonly newId?: () => string;
}

/** What one timer run did with one incident. */
export type FireOutcome =
  | { readonly kind: 'sent'; readonly index: number; readonly sends: EscalationSends; readonly messages: number }
  | { readonly kind: 'rearmed'; readonly reason: RearmReason; readonly at: number }
  | { readonly kind: 'stopped'; readonly reason: 'exhausted' | 'label_kept' }
  | { readonly kind: 'unchanged'; readonly reason: EscalateNoChange | 'not_due' }
  /** Another transaction holds the row (an ack, a person, another timer), or the row is gone: the next tick looks again. */
  | { readonly kind: 'skipped' }
  /**
   * A broken row, copy or input: the incident row is not changed and the timer stays due. The problem is logged at error level, and
   * the admins are paged once per incident (core escalation.ts item 12: a person must hear of it): a note event of kind
   * `escalation_invalid` and an outbox row `{ reason: 'escalation_invalid', audience: 'admins' }`. `paged`: this run wrote them.
   */
  | { readonly kind: 'invalid'; readonly field: string; readonly paged?: boolean };

/** What a person's escalation did (the API maps it to its answer). */
export type ManualOutcome =
  | {
      readonly kind: 'escalated';
      readonly index: number;
      /** The plan had ended and was started again from its first level (Q-56: a manual step may start the copied plan again). */
      readonly restart: boolean;
      /** Step 0 went out as well (Q-85 (4), `first_notice_and_step`). */
      readonly firstNotice: boolean;
      readonly messages: number;
    }
  | { readonly kind: 'unchanged'; readonly reason: EscalateNoChange }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly code: 'illegal_transition' | 'index_mismatch' }
  | { readonly kind: 'invalid'; readonly field: string };

type Lookup = { readonly step: EscalationStep | null } | { readonly field: string };

/**
 * The timer commands of a decision are only what escalate_at becomes; nothing else stores a timer. A command that the column does not
 * say (a schedule at another instant, a cancel that leaves the column set, a timer of another incident) is a defect: nothing is written.
 */
export function timerProblem(change: Pick<IncidentChange, 'incidentId' | 'patch' | 'timers'>): string | null {
  if (change.timers.some((t) => t.incidentId !== change.incidentId)) return 'timer of another incident';
  const scheduled = change.timers.filter((t) => t.kind === 'schedule');
  if (scheduled.length > 1) return 'several timers';
  const at = change.patch.escalateAt;
  if (scheduled.length === 1) return scheduled[0]?.at === at ? null : 'timer differs from escalate_at';
  if (change.timers.length > 0 && at !== null) return 'cancel keeps escalate_at';
  return null;
}

/** core/oncall lookupStep as core/incidents reads it; a copy that cannot be used is a field to report, never "the plan ended". */
export function lookupFor(snapshot: unknown, index: number, planBase: number): Lookup {
  try {
    const found = lookupStep(snapshot, index, { planBase });
    return { step: found === null ? null : { index: found.index, afterMs: found.afterMs, gapMs: found.gapMs } };
  } catch (error) {
    if (error instanceof OnCallError) return { field: `policy.${error.code}.${error.field}` };
    throw error;
  }
}

/** Incidents whose invalid timer this process has logged (see Escalator.#invalid); 10,000 keys of about 73 characters are under 1 MB. */
const MAX_LOGGED_INVALID = 10_000;

export class Escalator {
  readonly #loggedInvalid = new Set<string>();
  readonly #params: EscalationParams;
  readonly #logger: Logger;
  readonly #newId: () => string;

  constructor(options: EscalatorOptions) {
    const problem = escalationParamsProblem(options.params);
    if (problem !== null) throw new Error(`invalid escalation parameter: ${problem}`);
    this.#params = options.params;
    this.#logger = options.logger ?? silentLogger;
    this.#newId = options.newId ?? (() => uuidv7());
  }

  /**
   * The timer of one incident whose escalate_at was found due. A row another transaction holds is skipped (SKIP LOCKED), not waited
   * for: the ack of a person never waits for a timer, and two sweeps never decide the same incident at once.
   */
  async fire(scope: EscalationScope, incidentId: string, now: number): Promise<FireOutcome> {
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    if (!(await store.shareCompany())) return { kind: 'skipped' };
    const locked = await lockIncident(scope.query, scope.orgId, incidentId, 'skip');
    if (locked === null) return { kind: 'skipped' };
    const { incident } = locked;
    const where = { orgId: scope.orgId, incidentId };
    const broken = brokenColumn(incident, ...SPEAKING);
    if (broken !== null) return this.#timerInvalid(scope, incident, where, broken, now);
    // Nothing to look up for an incident that has no running timer (core answers the same; a broken copy would only make noise).
    if (incident.status !== 'triggered' || incident.escalateAt === null) {
      return { kind: 'unchanged', reason: incident.status === 'triggered' ? 'not_scheduled' : incident.status };
    }
    const looked = lookupFor(locked.snapshot, incident.escalationLevel + 1, incident.planBase);
    if ('field' in looked) return this.#timerInvalid(scope, incident, where, looked.field, now);
    const result = escalate(incident, {
      ...(await this.#context(store, scope, incident, now)),
      at: now,
      trigger: { kind: 'timer' },
      step: looked.step,
    });
    if (result.kind !== 'error' && result.warnings.length > 0) this.#logger.warn('escalation.warnings', { ...where, warnings: result.warnings });
    switch (result.kind) {
      case 'error':
        return this.#timerInvalid(scope, incident, where, result.error.field ?? result.error.code, now);
      case 'no_change':
        return { kind: 'unchanged', reason: result.reason };
      case 'rearm':
        // The timer of a step that is not due yet stays as it is: nothing to write.
        if (result.reason === 'not_due' && result.rearmAt === incident.escalateAt) return { kind: 'unchanged', reason: 'not_due' };
        await this.#write(store, result, false, now);
        return { kind: 'rearmed', reason: result.reason, at: result.rearmAt };
      case 'stop':
        await this.#write(store, result, false, now);
        return { kind: 'stopped', reason: result.reason };
      case 'changed': {
        const messages = await this.#write(store, result, true, now);
        return { kind: 'sent', index: result.incident.escalationLevel, sends: result.sends, messages };
      }
    }
  }

  /**
   * A person escalates (API POST /incidents/{id}/escalate, a push or Telegram ESCALATE button): the next step of the plan now, whatever
   * its due time (Q-40). A plan that has ended starts again from its first level (Q-56). Waits for a row another transaction holds.
   * The caller writes the audit entry of the person's action in the same transaction.
   *
   * `expectLevel`: the escalation level the person saw (incidents.escalation_level). When the incident is at another level by now (a
   * retried request, a redelivered button callback, a second press, the timer that moved meanwhile) nothing is sent and the answer is
   * unchanged/already_applied: one press pages at most one level. Without it every call takes the next step.
   */
  async manual(
    scope: EscalationScope,
    incidentId: string,
    actorId: string,
    now: number,
    options: { readonly expectLevel?: number } = {},
  ): Promise<ManualOutcome> {
    const { expectLevel } = options;
    if (expectLevel !== undefined && !(Number.isSafeInteger(expectLevel) && expectLevel >= 0)) return { kind: 'invalid', field: 'expectLevel' };
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    if (!(await store.shareCompany())) return { kind: 'not_found' };
    const locked = await lockIncident(scope.query, scope.orgId, incidentId, 'wait');
    if (locked === null) return { kind: 'not_found' };
    const { incident } = locked;
    const where = { orgId: scope.orgId, incidentId };
    const broken = brokenColumn(incident, ...SPEAKING);
    if (broken !== null) return this.#invalid(where, broken);
    if (incident.status === 'resolved') return { kind: 'refused', code: 'illegal_transition' };
    if (expectLevel !== undefined && incident.escalationLevel !== expectLevel) return { kind: 'unchanged', reason: 'already_applied' };
    let looked = lookupFor(locked.snapshot, incident.escalationLevel + 1, incident.planBase);
    // core escalation.ts item 6: a finished plan (the lookup gives null) is asked again as a new plan that begins at the next index.
    const restart = !('field' in looked) && looked.step === null;
    if (restart) looked = lookupFor(locked.snapshot, incident.escalationLevel + 1, incident.escalationLevel + 1);
    if ('field' in looked) return this.#invalid(where, looked.field);
    const neverTold = incident.lastStepAt === null && incident.lastNotifiedAt === null;
    const input: EscalateInput = {
      ...(await this.#context(store, scope, incident, now)),
      at: now,
      trigger: { kind: 'manual', actorId },
      step: looked.step,
      ...(restart ? { restart: true } : {}),
    };
    const result = escalate(incident, input);
    if (result.kind !== 'error' && result.warnings.length > 0) this.#logger.warn('escalation.warnings', { ...where, warnings: result.warnings });
    switch (result.kind) {
      case 'error':
        if (result.error.code === 'invalid_input') return this.#invalid(where, result.error.field ?? result.error.code);
        return { kind: 'refused', code: result.error.code };
      case 'no_change':
        return { kind: 'unchanged', reason: result.reason };
      case 'rearm':
      case 'stop':
        // core byPerson takes a step or changes nothing; a timer result here is a defect, and nothing is written.
        throw new Error(`manual escalation got a timer result: ${result.kind}`);
      case 'changed': {
        const firstNotice = neverTold && this.#params.manualNeverTold === 'first_notice_and_step';
        const step0: IncidentEventDraft = { type: 'notified', at: now, actorId: null, data: { reason: 'first_notice' } };
        const change = firstNotice ? { ...result, events: [step0, ...result.events] } : result;
        const messages = await this.#write(store, change, true, now);
        return { kind: 'escalated', index: result.incident.escalationLevel, restart, firstNotice, messages };
      }
    }
  }

  /** The input of core `escalate` that the database gives: the root incident, the windows and the state of the check. */
  async #context(store: IncidentStore, scope: EscalationScope, incident: Incident, now: number) {
    const root = incident.groupedInto === null ? null : await store.incident(incident.groupedInto);
    const windows = await store.windows(now);
    const state = await checkState(scope.query, scope.orgId, incident);
    return {
      mute: {
        windows,
        serviceIds: incident.rootServiceId === null ? [] : [incident.rootServiceId],
        suppressWhen: this.#params.suppressWhen,
      },
      root,
      checkDeleted: state.deleted,
      checkNoData: state.noData,
      params: this.#params.escalate,
    };
  }

  /**
   * The conditional UPDATE with its events, then (only when `send`) one outbox row per "notified" event. Returns the notify rows
   * written. T-378: the UPDATE also writes the realtime event of the change (incident.escalated for a step, incident.updated for a
   * rearm or a stop: escalate_at is shown), stamped with the decision instant `now`.
   */
  async #write(store: IncidentStore, change: IncidentChange, send: boolean, now: number): Promise<number> {
    const problem = timerProblem(change);
    if (problem !== null) throw new Error(`escalation timer defect: ${problem}`);
    await store.applyChange(change, { at: now, logger: this.#logger });
    if (!send) return 0;
    const payloads = notificationsOf(
      { incidentId: change.incidentId, envId: change.incident.envId, severity: change.incident.severity, events: change.events, stamp: { planBase: change.incident.planBase } },
      (reason) => this.#logger.warn('escalation.unknown_notify_reason', { reason }),
    );
    await store.notify(payloads);
    return payloads.length;
  }

  /**
   * A timer that cannot be decided: logged, and the admins of the environment are paged once per incident (the note event is the
   * mark; the row is locked, so two workers never both write it). The incident row itself is not changed. T-378: the panel hears of
   * the note as `incident.event` (once, with it; a payload the contract refuses is logged and left out).
   */
  async #timerInvalid(
    scope: EscalationScope,
    incident: Incident,
    where: Readonly<Record<string, unknown>>,
    field: string,
    now: number,
  ): Promise<FireOutcome> {
    this.#invalid(where, field);
    if (await invalidNoted(scope.query, scope.orgId, incident.id)) return { kind: 'invalid', field, paged: false };
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    const [eventId] = await store.appendEvents(incident.id, [{ type: 'note', at: now, actorId: null, data: { kind: INVALID_REASON, field } }]);
    await insertOutbox(scope.query, scope.orgId, adminsPayload(incident));
    if (eventId !== undefined) {
      const event = {
        type: 'incident.event',
        org_id: scope.orgId,
        env_id: incident.envId,
        at: realtimeAt(now),
        data: { incident_id: incident.id, event_id: eventId, event_type: 'note' },
      } as const;
      await writeRealtimeHints(scope.query, scope.orgId, [event], this.#logger);
    }
    return { kind: 'invalid', field, paged: true };
  }

  /**
   * Logged once per incident by this process, not on every idle re-decision (the timer decides a broken incident again after its pause
   * and after it was forgotten from its held set). The memory is bounded: MAX_LOGGED_INVALID keys, the oldest forgotten first, so a
   * forgotten incident is logged once more. The answer to the caller is the same every time.
   */
  #invalid(where: Readonly<Record<string, unknown>>, field: string): { readonly kind: 'invalid'; readonly field: string } {
    const key = `${String(where['orgId'])}/${String(where['incidentId'])}`;
    if (!this.#loggedInvalid.has(key)) {
      if (this.#loggedInvalid.size >= MAX_LOGGED_INVALID) {
        const oldest = this.#loggedInvalid.values().next();
        if (oldest.done !== true) this.#loggedInvalid.delete(oldest.value);
      }
      this.#loggedInvalid.add(key);
      this.#logger.error('escalation.invalid', new Error('escalation input is invalid'), { ...where, field });
    }
    return { kind: 'invalid', field };
  }
}
