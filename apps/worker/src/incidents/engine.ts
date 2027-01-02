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
//     database, on the first round that does not confirm the failure (Q-43). Every change and every opening also writes its realtime
//     event for the panel in its own statement (realtime.ts, T-378). An opening carries the deploy note of core findDeployLink
//     (deploy-link.ts, T-379) among its events.
//  4. After a round that confirms a failure: the maintenance label of the own incident may be lifted, and the incidents the check feeds
//     may send their repeat (core decideMaintenanceLift, decideRepeatNotification).
// Any conflict (zero rows, the unique open incident, a deadlock) rolls the whole transaction back and the caller runs it again.
import {
  decideMaintenanceLift,
  decideRepeatNotification,
  decideRound,
  type DeployLink,
  findDeployLink,
  type Incident,
  type IncidentChange,
  judgeRound,
  MAX_CLOCK_SKEW_MS,
  MAX_ROUNDS,
  type MaintenanceWindow,
  type MuteScope,
  type Round,
  type RoundDecision,
} from '@dozor/core/incidents';
import { uuidv7 } from '@dozor/database/client';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { openingRefusal } from './access.ts';
import { isComparison } from '@dozor/core/checks';
import { roundInvalidPayload } from '../notifier/core/payload.ts';
import { type Notified, notificationsOf, recoveryOf } from './notifications.ts';
import { ADMINS_POLICY_ID, chooseBinding, gapAfterStepZero, NO_GAP, type OpeningPolicy, openingPolicy } from './policy.ts';
import { type EngineParams, INTERIM_ENGINE_PARAMS } from './params.ts';
import { type AlertRules, type CheckColumns, clampQuorum, cooldownsMs, effectiveColumns, RULE_BOUNDS } from './alert-rules.ts';
import type { RealtimeStamp } from './realtime.ts';
import { RulesCache, type RulesCacheOptions, type RulesLookup } from './rules-cache.ts';
import { agentOf, ALL_CLOUD_LOCATIONS, expectedLocations, heartbeatRound, roundDeadline, trimHistory, withWorkingLocations } from './rounds.ts';
import {
  type CheckRow,
  type Cursor,
  type DecisionContext,
  IncidentStore,
  type Query,
  type ResultLock,
  type RoundToCreate,
  type StoredResult,
} from './store.ts';

export interface EngineOptions {
  readonly params?: EngineParams;
  readonly logger?: Logger;
  readonly newId?: () => string;
  /** Rounds read back for the flapping window at most; the read is max(flap_n, flap_m) * 3 below this (core needs max(n, m) not blind). */
  readonly historyLimit?: number;
  /** Undecided rounds of one check and environment decided in one transaction at most. */
  readonly settleLimit?: number;
  /** The cache of the alert rules (rules-cache.ts): TTL and size. */
  readonly rulesCache?: RulesCacheOptions;
  /**
   * The cloud locations of the installation that have a probe (config.ts CLOUD_LOCATIONS, T-546). A round never waits for another one:
   * it is not expected in a new round and not waited for in a stored one (rounds.ts). Absent: every known region (before T-546).
   */
  readonly cloudLocations?: readonly string[];
}

/** What one call did (for logs and tests). */
export interface EngineReport {
  decided: number;
  opened: number;
  changed: number;
  closed: number;
  messages: number;
}

/** Checks remembered for the once-per-version warnings, at most (the oldest forgotten first: it may warn once more). */
const WARNED_MAX = 10_000;

const emptyReport = (): EngineReport => ({ decided: 0, opened: 0, changed: 0, closed: 0, messages: 0 });

const TITLE_MAX = 300;

export class IncidentEngine {
  readonly #params: EngineParams;
  readonly #logger: Logger;
  readonly #newId: () => string;
  readonly #historyLimit: number;
  readonly #settleLimit: number;
  /** Checks already reported as having fewer locations than min_locations: the rules version of the report (once per check and version). */
  readonly #misconfigured = new Map<string, string>();
  /** Checks whose rules quorum was clamped (params.rules.quorumAboveLocations): the rules version of the report. */
  readonly #clampedWarned = new Map<string, string>();
  /** Heartbeat checks already reported as having no valid grace (once per check and process). */
  readonly #graceless = new Set<string>();
  readonly #rules: RulesCache;
  readonly #working: ReadonlySet<string>;

  constructor(options: EngineOptions = {}) {
    this.#params = options.params ?? INTERIM_ENGINE_PARAMS;
    this.#logger = options.logger ?? silentLogger;
    this.#newId = options.newId ?? (() => uuidv7());
    this.#historyLimit = Math.min(options.historyLimit ?? 200, MAX_ROUNDS);
    this.#settleLimit = options.settleLimit ?? 20;
    this.#rules = new RulesCache(options.rulesCache);
    const working = options.cloudLocations;
    this.#working = working === undefined ? ALL_CLOUD_LOCATIONS : new Set(working.filter((location) => ALL_CLOUD_LOCATIONS.has(location)));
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
    return this.#afterStored(store, check, result, now, await store.cursor(check.id, result.envId), null);
  }

  /**
   * The round the result writer creates with the result (store.ts storeResultOnce), planned as #afterStored would create it: null when
   * no round is created whatever the cursor says (no company or check, a round in the future, a heartbeat without a valid grace, no
   * expected location). Reads the offline agents of an agent check, after the due row was locked.
   */
  async roundPlan(
    scope: { readonly query: Query; readonly orgId: string },
    lock: ResultLock,
    result: { readonly roundAt: number },
    now: number,
  ): Promise<RoundToCreate | null> {
    const check = lock.check;
    if (!lock.company || check === null || inFuture(result.roundAt, now)) return null;
    const trustedUntil = now + MAX_CLOCK_SKEW_MS;
    if (check.kind === 'heartbeat') {
      const plan = heartbeatRound(result.roundAt, check.graceMin);
      return plan === null ? null : { at: result.roundAt, deadlineAt: plan.deadlineAt, expected: plan.expected, trustedUntil };
    }
    const agents = check.runFrom.map(agentOf).filter((id): id is string => id !== null);
    const offline = agents.length === 0 ? new Set<string>() : await new IncidentStore(scope.query, scope.orgId, this.#newId).offlineAgents(agents);
    const expected = expectedLocations(check.runFrom, offline, this.#working);
    if (expected.length === 0) return null;
    const deadlineAt = roundDeadline(result.roundAt, check.intervalS, check.timeoutMs, this.#params.roundSlackMs);
    return { at: result.roundAt, deadlineAt, expected, trustedUntil };
  }

  /**
   * afterResult for the result writer (T-222): the company row, the check, the cursor and whether the round exists were read by the
   * writer's own statements (store.ts lockForResult, storeResultOnce) in this transaction, after the due row was locked.
   */
  async afterStored(
    scope: { readonly query: Query; readonly orgId: string },
    loaded: { readonly lock: ResultLock; readonly stored: StoredResult; readonly planned: boolean },
    result: { readonly checkId: string; readonly envId: string; readonly roundAt: number },
    now: number,
  ): Promise<EngineReport> {
    if (!loaded.lock.company || loaded.lock.check === null) return emptyReport();
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    // A planned round was created by the writer's statement under the same conditions: nothing is left to create here.
    return this.#afterStored(store, loaded.lock.check, result, now, loaded.stored.cursor, loaded.planned || loaded.stored.roundExists);
  }

  /** `roundExists` true: the round row is there already, creating it would do nothing; null: not known. */
  async #afterStored(
    store: IncidentStore,
    check: CheckRow,
    result: { readonly envId: string; readonly roundAt: number },
    now: number,
    cursor: Cursor,
    roundExists: boolean | null,
  ): Promise<EngineReport> {
    // A round older than the newest decided one is never created: it could not be decided any more (core: stale). A cursor in the
    // future is not trusted (core round.ts), so a clock that jumped ahead does not stop new rounds.
    const last = trusted(cursor.lastRoundAt, now);
    if (inFuture(result.roundAt, now)) {
      // A round further ahead than clocks disagree is broken (core round.ts refuses it as invalid). It is not created, so it can never
      // move the cursor past the real rounds that come before it; the result itself is stored.
      this.#logger.warn('incident.round_in_future', { orgId: store.orgId, checkId: check.id, envId: result.envId });
    } else if (last === null || result.roundAt > last) {
      if (check.kind === 'heartbeat') {
        // One location, `heartbeat`, written by the heartbeat sweep (round_at = the fire instant), waiting for grace + settle + margin.
        const plan = heartbeatRound(result.roundAt, check.graceMin);
        if (plan === null) {
          // Without a valid grace no deadline can be set: no round, so the result opens nothing. A person must hear of it, once per
          // check and process. The heartbeat sweep gives the engine only ok/fail, which exist only for a config that parsed with the
          // same contract, so this path is a defence (a config changed between the evaluation and here, a defect).
          if (!this.#graceless.has(`${store.orgId}/${check.id}`)) {
            this.#graceless.add(`${store.orgId}/${check.id}`);
            this.#logger.error('incident.heartbeat_round_refused', new Error('the heartbeat grace is missing or invalid'), {
              orgId: store.orgId,
              checkId: check.id,
              envId: result.envId,
            });
          }
        } else if (roundExists !== true) await store.createRound(check.id, result.envId, result.roundAt, plan.deadlineAt, plan.expected);
      } else if (roundExists !== true) {
        const agents = check.runFrom.map(agentOf).filter((id): id is string => id !== null);
        const expected = expectedLocations(check.runFrom, await store.offlineAgents(agents), this.#working);
        if (expected.length > 0) {
          const deadline = roundDeadline(result.roundAt, check.intervalS, check.timeoutMs, this.#params.roundSlackMs);
          await store.createRound(check.id, result.envId, result.roundAt, deadline, expected);
        }
      }
    }
    // createRound changes no cursor: the one read before it is still the one of the first round decided.
    return this.#settle(store, check, result.envId, now, cursor);
  }

  /** Decides what can be decided of one check in one environment (the round sweep, after a deadline). Caller holds the due row. */
  async settle(scope: { readonly query: Query; readonly orgId: string }, checkId: string, envId: string, now: number): Promise<EngineReport> {
    const store = new IncidentStore(scope.query, scope.orgId, this.#newId);
    if (!(await store.shareCompany())) return emptyReport();
    const check = await store.check(checkId);
    return check === null ? emptyReport() : this.#settle(store, check, envId, now);
  }

  async #settle(store: IncidentStore, stored: CheckRow, envId: string, now: number, cursor?: Cursor): Promise<EngineReport> {
    const report = emptyReport();
    // The undecided rounds, the history of the first one and the alert rules of the environment in ONE statement (T-222, T-339): a
    // later round reads its own history (the first changed them). The flap pair of the rules is known only after the statement: the
    // history is read as far as the cached rules ask (the usual case: they did not change), or as far as any rules can ask (3 x the
    // largest flap, or the check's own) without a cached entry, and cut after. Rules changed to a longer window than was read, with a
    // full read: the history is read again with the right limit (one statement more, only right after such a change).
    const ticket = this.#rules.begin(store.orgId, envId);
    const read =
      ticket.entry === undefined ? this.#historyReadOf(stored) : this.#historyLimitOf(applyAlertRules(stored, this.#params, ticket.entry.rules, this.#working).check);
    const load = await store.settleLoad(stored.id, envId, this.#settleLimit, read, ticket.known);
    const { check, params, version } = this.#withRules(store, stored, envId, this.#rules.finish(ticket, load.rules));
    const limit = this.#historyLimitOf(check);
    const firstAt = load.undecided[0]?.at;
    const history = this.#judgedAsWorking(
      limit > read && load.history.length >= read && firstAt !== undefined
        ? await store.history(check.id, envId, firstAt, limit)
        : load.history.slice(-limit),
    );
    let first = true;
    for (const round of load.undecided) {
      const preload = first ? { history, ...(cursor === undefined ? {} : { cursor }) } : {};
      first = false;
      const status = await this.#decideOne(store, check, params, version, envId, round, now, report, preload);
      if (status === 'pending') break;
    }
    return report;
  }

  /** Stored rounds as they are judged: an undecided one never waits for a cloud location without a probe (rounds.ts, T-546). */
  #judgedAsWorking(rounds: readonly Round[]): Round[] {
    return rounds.map((round) => withWorkingLocations(round, this.#working));
  }

  /** How many rounds the flapping window of the check reads back at most. */
  #historyLimitOf(check: CheckRow): number {
    return Math.min(this.#historyLimit, Math.max(check.flapN, check.flapM) * 3);
  }

  /** What the settle statement reads before the rules are known: the history limit of any rules (largest flap) or of the check's columns. */
  #historyReadOf(check: CheckRow): number {
    return Math.min(this.#historyLimit, Math.max(RULE_BOUNDS.flap[1], check.flapN, check.flapM) * 3);
  }

  /**
   * The check and the parameters with the alert rules of the environment applied (alert-rules.ts): flap_n, flap_m and min_locations
   * (params.rules.checkColumns), the cooldowns of the repeats. An unusable stored document gives the interim rules and is logged by its
   * part and top-level field only (never its content).
   */
  #withRules(store: IncidentStore, stored: CheckRow, envId: string, looked: RulesLookup): { check: CheckRow; params: EngineParams; version: string } {
    const { rules, problem, version } = looked;
    if (problem !== null) {
      this.#logger.error('incident.alert_rules_unusable', new Error('stored alert rules are not usable, the interim rules apply'), {
        orgId: store.orgId,
        envId,
        part: problem.part,
        field: problem.field,
      });
    }
    const applied = applyAlertRules(stored, this.#params, rules, this.#working);
    // The warnings of a check are given once per check and rules version (a change of the rules re-arms them, review M3).
    const key = `${store.orgId}/${stored.id}/${envId}`;
    if (applied.clamped && this.#clampedWarned.get(key) !== version) {
      this.#remember(this.#clampedWarned, key, version);
      this.#logger.warn('incident.quorum_clamped', {
        orgId: store.orgId,
        checkId: stored.id,
        envId,
        rules: rules.minLocations,
        used: applied.check.minLocations,
      });
    }
    return { check: applied.check, params: applied.params, version };
  }

  /** A bounded map of the warnings already given: the oldest key goes first. */
  #remember(map: Map<string, string>, key: string, version: string): void {
    map.delete(key);
    map.set(key, version);
    while (map.size > WARNED_MAX) {
      const oldest = map.keys().next();
      if (oldest.done === true) break;
      map.delete(oldest.value);
    }
  }

  async #decideOne(
    store: IncidentStore,
    check: CheckRow,
    p: EngineParams,
    rulesVersion: string,
    envId: string,
    target: { readonly at: number; readonly deadlineAt: number },
    now: number,
    report: EngineReport,
    preload: { readonly cursor?: Cursor; readonly history?: Round[] },
  ): Promise<RoundDecision['status']> {
    const quorum = { ...p.quorum, minLocations: check.minLocations };
    const where = { orgId: store.orgId, checkId: check.id, envId };
    const cursor = preload.cursor ?? (await store.cursor(check.id, envId));
    const last = trusted(cursor.lastRoundAt, now);
    if (last !== null && target.at <= last) {
      // A round left undecided behind the cursor (a newer one was decided while it waited). Once its deadline has passed it is judged
      // as it stands, as the window of the newer rounds already counted it, so it keeps that place and the sweep stops finding it.
      if (now >= target.deadlineAt) {
        const round = this.#judgedAsWorking(await store.history(check.id, envId, target.at, 1))[0];
        const judged = round === undefined || round.at !== target.at ? null : judgeRound(round, now, quorum);
        await store.storeVerdict(check.id, envId, target.at, judged?.status === 'judged' ? judged.verdict : 'blind');
      }
      return 'stale';
    }

    const flap = { n: check.flapN, m: check.flapM, window: p.flapWindow };
    const needed = Math.max(flap.n, flap.m);
    const limit = this.#historyLimitOf(check);
    const read = preload.history ?? this.#judgedAsWorking(await store.history(check.id, envId, target.at, limit));
    const history = trimHistory(read, needed, limit);
    // A round that still waits for a location decides nothing: nothing else is read for it.
    const current = history[history.length - 1];
    const judged = current?.at === target.at && current.verdict === null ? judgeRound(current, now, quorum) : null;
    if (judged?.status === 'pending') return 'pending';

    const context = await store.decisionContext(check.id, envId, check.serviceId, now);
    const { open, alerts, windows } = context;
    const own = open.find((i) => i.kind === 'check' && i.rootCheckId === check.id) ?? null;
    // Without another open check incident in the environment there is nothing to group into: the graph is not used.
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
      dependency: { kind: 'graph' as const, dependsOn: others ? (context.dependsOn ?? new Map<string, string[]>()) : new Map<string, string[]>() },
      maintenanceWindows: windows,
      newIncidentId: this.#newId(),
      params: p.round,
    };
    // The wait after step 0 is read only by an opening (the policy the new incident is bound to, Q-56) and by a release of the own
    // incident (its copy). decideRound is pure: a second call decides the same, with the timer armed by the real wait, so a healthy or
    // closing round reads no policy.
    let opening: OpeningPolicy | null = null;
    let decision = decideRound({ ...input, escalation: NO_GAP });
    if (decision.status === 'decided') {
      const action = decision.outcome.action;
      if (action === 'open') {
        opening = await this.#openingPolicy(store, check, envId, context);
        decision = decideRound({ ...input, escalation: opening.gap });
      } else if (own !== null && (action === 'update' || action === 'group')) {
        decision = decideRound({ ...input, escalation: await this.#gapOf(store, own) });
      }
    }
    switch (decision.status) {
      case 'invalid': {
        // The check is not monitored until the input is fixed (core round.ts); a person must hear of it. Logged at error level (paging
        // the admins is the outbox row below, T-220). The round is closed with the verdict judgeRound gave it (the
        // problem was elsewhere, e.g. a broken own incident row), or as blind when it could not be judged, so later rounds go on and
        // the sweep does not find it again. A round in the future never moves the cursor (it would skip the real rounds before it).
        this.#logger.error('incident.round_invalid', new Error('round input is invalid'), { ...where, field: decision.field });
        if (!inFuture(target.at, now)) await store.moveCursor(check.id, envId, cursor.lastRoundAt, target.at);
        // The page of the admins (T-220) goes once per run: when the previous decided round of the check was not invalid. It is written
        // after the verdict, in the same transaction (a conflict rolls it back; a duplicate round is stale and never gets here).
        // Nobody can act in an archived environment or on a check outside its service: no page and no mark (as openings), so the first
        // invalid round after a restore pages.
        const reachable = openingRefusal(context.place) === null;
        const turned = await store.storeInvalidVerdict(check.id, envId, target.at, judged?.status === 'judged' ? judged.verdict : 'blind', reachable);
        if (turned && reachable) {
          await store.notifyRoundInvalid(roundInvalidPayload({ checkId: check.id, envId, roundAt: target.at, field: fieldOf(decision.field) }));
          report.messages += 1;
        }
        return 'invalid';
      }
      case 'stale':
      case 'pending':
        return decision.status;
      case 'decided':
        break;
    }
    report.decided += 1;
    const { cursor: move, outcome } = decision;
    // An opening that will insert takes the company row with the cursor and the verdict (one round trip less under the due row).
    const opens = outcome.action === 'open' && openingRefusal(context.place) === null && outcome.alert.isNew;
    // T-379: such an opening is linked with a deploy (deploy-link.ts); the same statement fences the deploys of its related services.
    const linkRoot = opens && outcome.action === 'open' ? outcome.incident.rootServiceId : null;
    await store.decide(move.checkId, move.envId, move.expect, move.set, move.verdict, opens, linkRoot === null ? null : { rootServiceId: linkRoot });
    if (decision.warnings.length > 0) this.#logger.warn('incident.round_warnings', { ...where, warnings: decision.warnings });
    // The read is capped at max(n, m) * 3 rounds; a window still short with a full read was cut by the cap (long blind stretches).
    // A short window of a new check (fewer rounds than the cap) is normal and not reported.
    if (decision.window.counted < decision.window.needed && read.length >= limit) {
      this.#logger.warn('incident.window_short', { ...where, counted: decision.window.counted, needed: decision.window.needed });
    }
    const misconfiguredKey = `${store.orgId}/${check.id}/${envId}`;
    if (decision.judged.misconfigured && this.#misconfigured.get(misconfiguredKey) !== rulesVersion) {
      // Fewer locations than min_locations: under "block" the quorum is never met (core quorum.ts). Once per check and process.
      this.#remember(this.#misconfigured, misconfiguredKey, rulesVersion);
      this.#logger.warn('incident.quorum_misconfigured', { ...where, required: check.minLocations, selected: selectedLocations(current, p) });
    }

    // fedBy of the check as read after an opening (openIncident reads it in its own statement).
    let fed: Incident[] | null = null;
    switch (outcome.action) {
      case 'none':
        // Nothing was changed since the context was read: fedBy is the open incidents the check owns or has an alert row in.
        fed = fedOf(context, check.id);
        break;
      case 'close': {
        for (const closure of [...outcome.closed].sort(byIncident)) {
          await store.applyChange(closure, this.#stamp(now));
          const recovery = recoveryOf(closure, closure.incident.envId, closure.incident.severity);
          if (recovery !== null) {
            // The message is recorded like every other one, with its reason.
            await store.appendEvents(closure.incidentId, [{ type: 'notified', at: now, actorId: null, data: { reason: 'recovery' } }]);
            await this.#send(store, [recovery], report);
          }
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
        const refusal = openingRefusal(context.place);
        if (refusal !== null) {
          this.#logger.warn('incident.open_refused', { ...where, reason: refusal });
          break;
        }
        // Set whenever the outcome is "open" (above); the fallback only satisfies the type.
        const policy = opening ?? (await this.#openingPolicy(store, check, envId, context));
        if (policy.problem !== null) this.#logger.warn('incident.policy_unusable', { ...where, problem: policy.problem });
        const detail = check.kind === 'http' ? await store.comparisonFailure(check.id, envId, target.at) : null;
        const incident = { incident: outcome.incident, title: titleOf(check, detail), policy };
        const payloads = notificationsOf(about(outcome.incident, outcome.events), this.#unknownReason);
        // T-379 "possibly caused by deploy X": the note of core is one more event of the opening statement (only after the fence of
        // decide, i.e. when `opens`; otherwise openIncident refuses the opening anyway). It sends nothing (not a `notified` event).
        const link = linkRoot === null ? null : await this.#deployLink(store, outcome.incident, linkRoot, p, where);
        const events = link === null ? outcome.events : [...outcome.events, link.event];
        // The company row is held from here to COMMIT by every opening of the company: one statement after the lock (T-222). The alert
        // of an opening is always new (core opening.ts); openIncident refuses any other.
        const opened = await store.openIncident(incident, events, outcome.alert, payloads, { checkId: check.id, envId }, opens, this.#stamp(now));
        fed = opened.fed;
        if (!opened.opened) {
          // T-279: the place was read before the company row was granted; an archive that held it meanwhile is seen only now. Nothing was
          // written but the decided round (as for any refused opening).
          this.#logger.warn('incident.open_refused', { ...where, reason: opened.refusal });
          break;
        }
        report.messages += payloads.length;
        report.opened += 1;
        break;
      }
      case 'update':
        await this.#apply(store, outcome.change, now, report);
        await store.upsertAlert(outcome.alert);
        break;
      case 'group': {
        // The root change and the own change each send by their own events: a first_notice of a released own incident goes to its
        // step-0 audience even when the root sends nothing.
        const changes = outcome.own === null ? [outcome.change] : [outcome.change, outcome.own];
        for (const change of changes.sort(byIncident)) await this.#apply(store, change, now, report);
        await store.upsertAlert(outcome.alert);
        break;
      }
    }
    if (decision.judged.verdict === 'fail') await this.#afterFailure(store, check, p, envId, now, windows, report, fed);
    return 'decided';
  }

  /** Lift of the own incident's label, then the repeats of every incident the failing check feeds. */
  async #afterFailure(
    store: IncidentStore,
    check: CheckRow,
    p: EngineParams,
    envId: string,
    now: number,
    windows: readonly MaintenanceWindow[],
    report: EngineReport,
    fed: readonly Incident[] | null,
  ): Promise<void> {
    const mute = (i: Incident): MuteScope => ({
      windows,
      serviceIds: i.rootServiceId === null ? [] : [i.rootServiceId],
      suppressWhen: p.suppressWhen,
    });
    const where = { orgId: store.orgId, checkId: check.id, envId };
    for (const one of fed ?? (await store.fedBy(check.id, envId))) {
      let incident = one;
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
          await this.#apply(store, lift, now, report);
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
      if (repeat.status === 'notify') await this.#apply(store, repeat.change, now, report);
    }
  }

  /**
   * One change: its conditional update (with its realtime event, T-378) and events, then one outbox row per "notified" event, by its
   * reason.
   */
  async #apply(store: IncidentStore, change: IncidentChange, now: number, report: EngineReport): Promise<void> {
    await store.applyChange(change, this.#stamp(now));
    report.changed += 1;
    await this.#send(store, notificationsOf(about(change.incident, change.events), this.#unknownReason), report);
  }

  /**
   * T-378: every change the engine writes carries one realtime event for the panel, in the statement of the change, stamped with the
   * decision instant that went into the rows (`now`, also the `at` of its events).
   */
  #stamp(now: number): RealtimeStamp {
    return { at: now, logger: this.#logger };
  }

  async #send(store: IncidentStore, payloads: Parameters<IncidentStore['notify']>[0], report: EngineReport): Promise<void> {
    await store.notify(payloads);
    report.messages += payloads.length;
  }

  readonly #unknownReason = (reason: string): void => {
    this.#logger.warn('incident.unknown_notify_reason', { reason });
  };

  async #openingPolicy(store: IncidentStore, check: CheckRow, envId: string, context: DecisionContext): Promise<OpeningPolicy> {
    const policyId = chooseBinding(context.bindings, {
      serviceId: check.serviceId,
      checkKind: check.kind,
      severity: check.severity,
    });
    const rows = policyId === null ? null : await store.policy(policyId);
    // The admins are read only when the incident gets their copy (no policy bound, or the bound one cannot be copied).
    const copied = openingPolicy(rows, []);
    return copied.snapshot.policyId === ADMINS_POLICY_ID ? openingPolicy(rows, context.admins) : copied;
  }

  /**
   * T-379: the deploy link of core (`findDeployLink`) for a new incident of `rootServiceId`, from its start (never the processing clock),
   * read after the fence (deploy-link.ts). null: no deploy in the window, or parameters core refuses (logged at error level, the incident
   * opens without the link: a hint never stops an opening).
   */
  async #deployLink(
    store: IncidentStore,
    incident: Pick<Incident, 'envId' | 'startedAt'>,
    rootServiceId: string,
    p: EngineParams,
    where: Readonly<Record<string, string>>,
  ): Promise<DeployLink | null> {
    // The ids as the database gives them (lower case): core compares the environment as text.
    const ask = { incident: { envId: incident.envId.toLowerCase(), startedAt: incident.startedAt }, windowMs: p.deployLinkWindowMs };
    // Core judges the window and the start before anything is read (a broken instant would not even make a query).
    if (findDeployLink({ ...ask, relatedServiceIds: new Set(), deploys: [] }).status === 'invalid_params') {
      this.#logger.error('incident.deploy_link_invalid', new Error('deploy link parameters are invalid'), where);
      return null;
    }
    const { related, deploys } = await store.deployCandidates(incident.envId, rootServiceId, incident.startedAt, p.deployLinkWindowMs);
    const found = findDeployLink({ ...ask, relatedServiceIds: related, deploys });
    return found.status === 'linked' ? found.link : null;
  }

  /** The wait after step 0 in the copy of an existing incident (a release or a lift arms its timer with it). */
  async #gapOf(store: IncidentStore, incident: Incident) {
    const copy = await store.policyCopy(incident.id);
    return copy === null ? { kind: 'unknown' as const } : gapAfterStepZero(copy.snapshot, incident.planBase, copy.policyId);
  }
}

/**
 * The check and the engine parameters with the alert rules of an environment: the flapping pair and the quorum (params.rules.checkColumns)
 * and the cooldowns of the repeats. Nothing else changes: the open questions (Q-16, Q-27, Q-29, Q-31, Q-41, ...) stay the engine's.
 */
export function applyAlertRules<C extends CheckColumns & Pick<CheckRow, 'kind' | 'runFrom'>>(
  check: C,
  params: EngineParams,
  rules: AlertRules,
  working: ReadonlySet<string> = ALL_CLOUD_LOCATIONS,
): { check: C; params: EngineParams; clamped: boolean } {
  const { quorumFromRules, ...columns } = effectiveColumns(check, rules, params.rules.checkColumns);
  const counted = countedLocations(check, params, working);
  const quorum = clampQuorum({ ...columns, quorumFromRules }, check.minLocations, counted, params.rules.quorumAboveLocations);
  return {
    check: { ...check, ...columns, minLocations: quorum.minLocations },
    params: { ...params, repeat: { ...params.repeat, cooldownMs: cooldownsMs(rules, params.rules.zeroCooldownMs) } },
    clamped: quorum.clamped,
  };
}

/**
 * The locations a check's quorum is counted over, from its configuration (core quorum.ts `selected`, as selectedLocations reads a
 * round): cloud locations alone when there are agents too (agents confirm alone, Q-41), unless agents count as locations. null: no
 * quorum (no cloud location: an agent-only check or a heartbeat, core confirms with any one agent whatever min_locations says).
 * A cloud location outside `working` (no probe, T-546) is never expected, so it is not counted.
 */
export function countedLocations(
  check: Pick<CheckRow, 'kind' | 'runFrom'>,
  params: Pick<EngineParams, 'quorum'>,
  working: ReadonlySet<string> = ALL_CLOUD_LOCATIONS,
): number | null {
  if (check.kind === 'heartbeat') return null;
  const agents = check.runFrom.filter((location) => agentOf(location) !== null).length;
  // Entries that are neither an agent nor a known region are counted as before; a known region only while it has a probe.
  const clouds = check.runFrom.filter((location) => agentOf(location) === null && (!ALL_CLOUD_LOCATIONS.has(location) || working.has(location))).length;
  if (clouds === 0) return null;
  return params.quorum.agentWithClouds === 'counts_as_location' ? clouds + agents : clouds;
}

/** core round.ts inFuture: an instant on the round clock further in the future than clocks can disagree is broken. Mirrored exactly
 * (core does not export it): v > at + MAX_CLOCK_SKEW_MS. */
function inFuture(v: number | null, at: number): boolean {
  return v !== null && v > at + MAX_CLOCK_SKEW_MS;
}

/** The field core named, as the page schema takes it (1..200 UTF-16 units like zod .max; a path, never a value). */
export function fieldOf(field: string): string {
  const cut = (field === '' ? 'round' : field).slice(0, 200);
  const last = cut.charCodeAt(cut.length - 1);
  // a cut in the middle of a surrogate pair leaves half a character that jsonb refuses
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** A cursor in the future is not trusted (core round.ts). */
function trusted(v: number | null, at: number): number | null {
  return inFuture(v, at) ? null : v;
}

/** How many locations the quorum of a round is counted over (core quorum.ts judgeRound, `selected`). */
export function selectedLocations(round: Round | undefined, params: Pick<EngineParams, 'quorum'>): number {
  const expected = round?.expected ?? [];
  const clouds = expected.filter((e) => e.source === 'cloud').length;
  const agents = expected.filter((e) => e.source === 'agent').length;
  if (clouds === 0) return agents;
  return params.quorum.agentWithClouds === 'counts_as_location' ? clouds + agents : clouds;
}

/** store.fedBy from a decision context that nothing has changed since (its order: by id). */
function fedOf(context: DecisionContext, checkId: string): Incident[] {
  const alerted = new Set(context.alerts.map((a) => a.incidentId));
  return context.open
    .filter((i) => (i.kind === 'check' && i.rootCheckId === checkId) || alerted.has(i.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const byIncident = (a: { readonly incidentId: string }, b: { readonly incidentId: string }): number =>
  a.incidentId < b.incidentId ? -1 : a.incidentId > b.incidentId ? 1 : 0;

/**
 * What a change of `incident` (the row after the change) sends (notifications.ts). T-212: the messages carry the plan base of that row, so
 * a step-0 message is resolved against the plan base of the decision even when the escalation moved on before the fan-out. They carry no
 * decision instant (`at`): the engine decides at its own clock (`now` of the result writer or the round sweep, Date.now() of the worker,
 * also the `at` of its events), not on the database clock; without `at` the fan-out uses the row's created_at, the database time of this
 * very transaction. A recovery message (recoveryOf) is not stamped: the fan-out reads a payload plan base only for step 0 and an indexed
 * escalation, and recovery has no decision instant on the database clock either.
 */
export const about = (incident: Incident, events: IncidentChange['events']): Notified => ({
  incidentId: incident.id,
  envId: incident.envId,
  severity: incident.severity,
  events,
  stamp: { planBase: incident.planBase },
});

/** The title of a check incident: the service and the kind of the check (a check has no name of its own). */
export function titleOf(check: Pick<CheckRow, 'serviceName' | 'kind'>, detail: string | null = null): string {
  if (detail !== null && isComparison(detail)) {
    const prefix = [...check.serviceName].slice(0, TITLE_MAX - detail.length - 2).join('');
    return `${prefix}: ${detail}`;
  }
  return [...`${check.serviceName} · ${check.kind}`].slice(0, TITLE_MAX).join('');
}
