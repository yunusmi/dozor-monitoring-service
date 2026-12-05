// The on-call resolver: who an outbox message of an incident goes to, by its audience (../incidents/notifications.ts). The step is
// looked up in the copy of the policy the incident opened with (Q-56 A), its targets are turned into people at `at` by core/oncall
// resolveTargets, and nobody on call pages the company admins (Q-40, owner 2026-12-03: onNobody = notify_admins with the user ids of
// the owners and admins who may see the environment of the incident, owners first). Read only, in the tenant scope of the company.
//
// The notifier (T-052) asks it for every message whose audience follows the policy (step0, escalation, incident) and picks the
// channels of each person (routes, personal rules); `repeat` and `recovery` follow the route matrix, not the policy.
// `at` is the instant of the decision that wrote the message (payload.at, T-212; a row without it: the outbox row's created_at): who is on call then, not when the
// message happens to be sent.
import type { Severity } from '@dozor/core/incidents';
import {
  isSnapshotId,
  lookupStep,
  MAX_ADMINS,
  MAX_OVERRIDES,
  OnCallError,
  readSnapshot,
  type Recipient,
  type Resolution,
  resolveTargets,
  type ResolveWarning,
  type Schedule,
  type Target,
} from '@dozor/core/oncall';
import { isUuid } from '@dozor/database/client';
import type { Audience } from '../incidents/notifications.ts';
import type { Query } from '../incidents/store.ts';
import type { Logger } from '../logger.ts';
import { silentLogger } from '../logger.ts';
import { toCoreSchedule } from './schedules.ts';

export interface AudienceRequest {
  readonly incidentId: string;
  /** `admins`: a message to the company admins of the environment (escalator.ts: a timer that cannot be decided, reason escalation_invalid). */
  readonly audience: Audience | 'admins';
  /** The step of an `escalation` message (NotifyPayload.index); not read for the other audiences. */
  readonly index?: number;
}

export type ResolvedAudience =
  | {
      readonly kind: 'people';
      /** The global step index (oncall PlanStep.index) the people were resolved for. */
      readonly index: number;
      readonly recipients: readonly Recipient[];
      readonly warnings: readonly ResolveWarning[];
      /** Direct user targets of the step who are no longer members of the company: left out, to be reported. */
      readonly departed: readonly string[];
    }
  /** The `admins` audience: the owners and admins who may see the environment, owners first. */
  | { readonly kind: 'admins'; readonly recipients: readonly Recipient[]; readonly warnings: readonly ResolveWarning[] }
  /** `repeat` and `recovery`: the route matrix decides, not the policy. */
  | { readonly kind: 'routes' }
  /** The incident is not there (deleted with its company or environment). */
  | { readonly kind: 'gone' }
  /** The index lies past the end of the plan. */
  | { readonly kind: 'past_end' }
  /**
   * The copy of the policy, the incident row or the request cannot be used (`field` says what). `admins` are the people still left to
   * page (Q-40); the caller reports it.
   */
  | { readonly kind: 'broken'; readonly field: string; readonly admins: readonly string[] };

export interface ResolverOptions {
  readonly logger?: Logger;
}

type Row = Readonly<Record<string, unknown>>;

const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isSeverity = (v: unknown): v is Severity => v === 'warning' || v === 'critical';

/**
 * The plan base of a step index. An index of the current plan uses the stored base. An older index (a message written before a manual
 * restart, resolved after it) belongs to an earlier plan: a plan is restarted only once it ran to its end (core escalation.ts item 6), so
 * every plan spans exactly `total` indexes and the earlier ones began at multiples of it.
 */
export function planBaseOf(index: number, storedBase: number, total: number): number {
  return index >= storedBase ? storedBase : index - (index % total);
}

/**
 * The admins paged in place of a step whose every target left the company, shaped as core pages them when nobody is on call
 * (fallback to the admins, reason all_on_vacation, at most MAX_ADMINS); an explicit nobody when there is no admin either.
 */
export function adminsInstead(admins: readonly string[]): { recipients: Recipient[]; warnings: ResolveWarning[] } {
  const ids = [...new Set(admins.filter(isUuid))];
  const paged = ids.slice(0, MAX_ADMINS);
  const recipients: Recipient[] = paged.map((userId) => ({
    type: 'user',
    userId,
    via: null,
    muted: false,
    fallback: { to: 'admins', reason: 'all_on_vacation' },
  }));
  if (recipients.length === 0) recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' });
  return { recipients, warnings: ids.length > MAX_ADMINS ? [{ code: 'admins_truncated' }] : [] };
}

export class OnCallResolver {
  readonly #logger: Logger;

  constructor(options: ResolverOptions = {}) {
    this.#logger = options.logger ?? silentLogger;
  }

  async resolve(scope: { readonly query: Query; readonly orgId: string }, request: AudienceRequest, at: number): Promise<ResolvedAudience> {
    if (request.audience === 'repeat' || request.audience === 'recovery') return { kind: 'routes' };
    const { query, orgId } = scope;
    if (!isUuid(request.incidentId)) return { kind: 'gone' };
    const row = (
      await query(
        `SELECT env_id, severity, escalation_level, escalation_plan_base, escalation_policy_snapshot FROM incidents
          WHERE org_id = $1 AND id = $2`,
        [orgId, request.incidentId],
      )
    )[0];
    if (row === undefined) return { kind: 'gone' };
    const envId = String(row['env_id']);
    const admins = await this.#admins(query, orgId, envId);
    if (request.audience === 'admins') {
      const ids = [...new Set(admins.filter(isUuid))];
      const recipients: Recipient[] = ids.slice(0, MAX_ADMINS).map((userId) => ({ type: 'user', userId, via: null, muted: false }));
      if (recipients.length === 0) recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' });
      return { kind: 'admins', recipients, warnings: ids.length > MAX_ADMINS ? [{ code: 'admins_truncated' }] : [] };
    }
    const where = { orgId, incidentId: request.incidentId, audience: request.audience };
    const broken = (field: string): ResolvedAudience => {
      this.#logger.error('oncall.audience_unusable', new Error('the audience cannot be resolved'), { ...where, field });
      return { kind: 'broken', field, admins };
    };
    const index = request.audience === 'step0' ? 0 : request.audience === 'incident' ? row['escalation_level'] : request.index;
    if (!isIndex(index)) return broken('index');
    const storedBase = row['escalation_plan_base'];
    if (!isIndex(storedBase)) return broken('incident.planBase');
    const severity = row['severity'];
    if (!isSeverity(severity)) return broken('incident.severity');
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return broken('at');

    let targets: readonly Target[];
    try {
      const snapshot = readSnapshot(row['escalation_policy_snapshot']);
      const total = snapshot.levels.length * (snapshot.repeatTimes + 1);
      const step = lookupStep(snapshot, index, { planBase: planBaseOf(index, storedBase, total) });
      if (step === null) return { kind: 'past_end' };
      targets = step.targets;
    } catch (error) {
      if (error instanceof OnCallError) return broken(`policy.${error.code}.${error.field}`);
      throw error;
    }

    // A direct user target who left the company (or whose id can never be a member) is nobody to page: it is taken out BEFORE the
    // targets are resolved and reported. People reached through a schedule are members already (schedules.ts).
    const directUsers = [...new Set(targets.flatMap((t) => (t.type === 'user' ? [t.userId] : [])))];
    const members = await this.#members(query, orgId, directUsers.filter(isUuid));
    const departed = directUsers.filter((userId) => !members.has(userId));
    const reachable = targets.filter((t) => t.type !== 'user' || members.has(t.userId));
    if (departed.length > 0) this.#logger.warn('oncall.departed_targets', { ...where, index, count: departed.length });
    // core pages the admins only for a schedule that has nobody on call. A step whose every target left is the same situation (the
    // people of the step are not there, as a member who left a layer is "on vacation"): it pages the admins with that reason (Q-40).
    if (reachable.length === 0 && departed.length > 0) return { kind: 'people', index, ...adminsInstead(admins), departed };

    const scheduleIds = [...new Set(reachable.flatMap((t) => (t.type === 'schedule' && isUuid(t.scheduleId) ? [t.scheduleId] : [])))];
    const schedules = await this.#schedules(query, orgId, scheduleIds, at);
    let resolution: Resolution;
    try {
      resolution = resolveTargets(reachable, at, { schedules, severity, onNobody: 'notify_admins', admins });
    } catch (error) {
      if (error instanceof OnCallError) return broken(`oncall.${error.code}.${error.field}`);
      throw error;
    }
    return { kind: 'people', index, recipients: resolution.recipients, warnings: resolution.warnings, departed };
  }

  /** Owners and admins who may see the environment (unlimited, or the environment in their scope), owners first; one more than core pages. */
  async #admins(query: Query, orgId: string, envId: string): Promise<string[]> {
    const rows = await query(
      `SELECT user_id FROM memberships
        WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
        ORDER BY role = 'owner' DESC, user_id LIMIT $3`,
      [orgId, envId, MAX_ADMINS + 1],
    );
    return rows.map((r) => String(r['user_id']));
  }

  async #members(query: Query, orgId: string, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await query('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])', [orgId, [...new Set(userIds)]]);
    return new Set(rows.map((r) => String(r['user_id'])));
  }

  /**
   * The schedules the targets name, as core reads them at `at`. An unknown or unreadable one is left out, and so is a target whose id is
   * not a uuid: core then answers unknown_schedule and pages the admins.
   */
  async #schedules(query: Query, orgId: string, scheduleIds: readonly string[], at: number): Promise<Record<string, Schedule>> {
    const out: Record<string, Schedule> = {};
    if (scheduleIds.length === 0) return out;
    const heads = await query(
      `SELECT id, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers
         FROM schedules WHERE org_id = $1 AND id = ANY ($2::uuid[])`,
      [orgId, scheduleIds],
    );
    if (heads.length === 0) return out;
    const layers = await query(
      `SELECT schedule_id, kind, rotation_days, members, offset_days, restrictions FROM schedule_layers
        WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) ORDER BY schedule_id, kind, id`,
      [orgId, scheduleIds],
    );
    // Only the overrides that cover `at` can decide who is on call at `at`.
    const overrides = await query(
      `SELECT schedule_id, id, kind, user_id, starts_at, ends_at, created_by, created_at FROM schedule_overrides
        WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) AND starts_at <= $3 AND ends_at > $3
        ORDER BY created_at DESC, id LIMIT $4`,
      [orgId, scheduleIds, new Date(at), MAX_OVERRIDES],
    );
    const listed = layers.flatMap((r) => (Array.isArray(r['members']) ? r['members'].filter((m): m is string => typeof m === 'string') : []));
    const members = await this.#members(query, orgId, listed.filter(isUuid));
    const of = (rows: readonly Row[], id: string): Row[] => rows.filter((r) => String(r['schedule_id']) === id);
    for (const head of heads) {
      const id = String(head['id']);
      if (!isSnapshotId(id)) continue;
      const converted = toCoreSchedule({ schedule: head, layers: of(layers, id), overrides: of(overrides, id) }, members, at);
      if (converted.problems.length > 0) this.#logger.warn('oncall.schedule_problems', { orgId, scheduleId: id, problems: converted.problems });
      if (converted.schedule !== null) out[id] = converted.schedule;
    }
    return out;
  }
}
