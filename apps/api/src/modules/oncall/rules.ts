// Pure rules of the on-call module: stored rows to core/oncall and to the answers of the contract, requests to stored rows, and the
// issues of core to errors of the API. Who is on call and when is never computed here: that is @dozor/core/oncall.
import type { z } from 'zod';
import {
  MAX_INSTANT,
  MAX_REPORTED_PATHS,
  ignoredEntries,
  type Issue,
  type Layer,
  type Override as CoreOverride,
  type Policy as CorePolicy,
  type Recipient as CoreRecipient,
  type Restriction,
  type ResolveWarning,
  type Schedule as CoreSchedule,
  type Segment,
  type Target as CoreTarget,
  type Vacation,
} from '@dozor/core/oncall';
import { CheckKind, Severity } from '@dozor/contracts/common';
import { type Policy, Target } from '@dozor/contracts/policies';
import type { Schedule, TimelineSegment } from '@dozor/contracts/oncall';
import { ApiError } from '../../app/index.ts';
import type { OnCallWarningAnswer, OverrideItem, RecipientAnswer } from './descriptors.ts';
import type { BindingRecord, LayerRecord, OverrideRecord, PolicyRecord, ScheduleRecord, SwapRecord } from './store.ts';
import { StoredDataError } from './store.ts';

/** Half-open [from, to), epoch ms. */
export interface Window {
  readonly from: number;
  readonly to: number;
}

/**
 * Q-40 as the web R1 applies it (apps/web features/oncall model.ts ORDER_CHECK_DAYS): a new schedule or rotation order must not put one
 * person on both layers at once in the next 120 days. Further out the engine still makes the reserve an explicit nobody (same_as_primary).
 */
export const SAME_PERSON_CHECK_DAYS = 120;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A stored restriction as the worker reads it (apps/worker escalation schedules.ts restrictionsOf): `type` critical_only with `from` and
 * `to` as text; other keys are not looked at. Both sides must read a stored row alike, or the timeline and the page disagree.
 */
function readRestriction(item: unknown): Restriction | null {
  if (!isRecord(item)) return null;
  const { type, from, to } = item;
  if (type !== 'critical_only' || typeof from !== 'string' || typeof to !== 'string') return null;
  return { type: 'critical_only', from, to };
}

/** A restriction of a request: exactly `type`, `from` and `to`, so nothing unknown is ever stored. */
function shapedRestriction(item: unknown): Restriction | null {
  return isRecord(item) && Object.keys(item).length === 3 ? readRestriction(item) : null;
}

/** Stands in for a stored element of another shape, at its own index, so that core lists it under that path and never applies it. */
const UNUSABLE: Restriction = { type: 'critical_only', from: '', to: '' };

/** The restrictions of a stored layer for core; `problems` gets the path of a column that is not a list (core cannot see that). */
function restrictionsOf(stored: unknown, path: string, problems: string[]): Restriction[] | undefined {
  if (stored === null || stored === undefined) return undefined;
  if (!Array.isArray(stored)) {
    problems.push(`${path}.restrictions`);
    return undefined;
  }
  return stored.map((item: unknown) => readRestriction(item) ?? UNUSABLE);
}

/**
 * core Override with the row id, swaps too, exactly as the worker gives it (apps/worker escalation schedules.ts): of two overrides
 * created at the same instant core lets the greater id win (Q-44), so both must see the same ids. A second accept of a swap is refused
 * by the status of the request, not by this id.
 */
export function coreOverrideOf(o: OverrideRecord): CoreOverride {
  return {
    id: o.id,
    kind: o.kind,
    createdAt: o.createdAt.getTime(),
    userId: o.userId,
    startsAt: o.startsAt.getTime(),
    endsAt: o.endsAt.getTime(),
    ...(o.createdBy === null ? {} : { createdBy: o.createdBy }),
  };
}

export interface CoreScheduleOf {
  readonly schedule: CoreSchedule;
  /** Paths core cannot report itself (a restrictions column that is not a list). */
  readonly problems: readonly string[];
}

/** Members listed in a layer who are not members of the company any more. */
export function departedOf(rec: ScheduleRecord, members: ReadonlySet<string>): string[] {
  return [...new Set(rec.layers.flatMap((l) => l.members))].filter((userId) => !members.has(userId));
}

/**
 * A stored schedule as core reads it for questions inside `window`: the overrides given (those that touch the window), and a vacation
 * over the whole window for every listed member who left the company (core skips them and the next member covers; the rotation does
 * not shift, Q-40). There is no vacation calendar in the database yet. Q-40: same_person_both_layers false is 'forbid'.
 */
export function coreScheduleOf(rec: ScheduleRecord, overrides: readonly OverrideRecord[], departed: readonly string[], window: Window): CoreScheduleOf {
  const problems: string[] = [];
  const layers: Layer[] = rec.layers.map((l, i) => {
    const restrictions = restrictionsOf(l.restrictions, `layers[${i}]`, problems);
    return { kind: l.kind, rotationDays: l.rotationDays, members: [...l.members], offsetDays: l.offsetDays, ...(restrictions === undefined ? {} : { restrictions }) };
  });
  const from = Math.max(0, window.from);
  const to = Math.min(MAX_INSTANT, window.to);
  const vacations: Vacation[] = to > from ? departed.map((userId) => ({ userId, startsAt: from, endsAt: to })) : [];
  return {
    schedule: {
      id: rec.id,
      timezone: rec.timezone,
      handoffDow: rec.handoffDow,
      handoffTime: rec.handoffTime,
      anchorDate: rec.anchorDate,
      rules: { samePersonBothLayers: rec.samePersonBothLayers ? 'allow' : 'forbid' },
      layers,
      overrides: overrides.map(coreOverrideOf),
      vacations,
    },
    problems,
  };
}

/** The warning core gives when it skipped stored entries (paths only, never values). */
export type IgnoredEntries = Extract<OnCallWarningAnswer, { code: 'ignored_entries' }>;

/** The ignored_entries warning of a schedule (core ignoredEntries plus what core cannot see), or null when nothing was skipped. */
export function ignoredWarning(converted: CoreScheduleOf): IgnoredEntries | null {
  const paths = [...converted.problems, ...ignoredEntries(converted.schedule)].slice(0, MAX_REPORTED_PATHS);
  return paths.length === 0 ? null : { code: 'ignored_entries', schedule_id: converted.schedule.id, paths };
}

/**
 * An instant of the request as core takes it: a Timestamp of the contract may still lie before 1970 or after 9999 in UTC
 * (`1970-01-01T00:00:00+01:00`); such a value is refused at its field, never computed or echoed.
 */
export function instantOf(text: string, field: string): number {
  const ms = Date.parse(text);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_INSTANT) throw new ApiError('validation_failed', 'the time is outside 1970..9999 (UTC)', { field });
  return ms;
}

/** The warning when more overrides touch a question than core is given (the newest `limit` are, Q-44). */
export function truncatedWarning(scheduleId: string, limit: number): OnCallWarningAnswer {
  return { code: 'overrides_truncated', schedule_id: scheduleId, limit };
}

/** Overrides read with one row more than `limit`: the newest `limit` and whether there were more. */
export function capped<T>(rows: readonly T[], limit: number): { readonly rows: readonly T[]; readonly truncated: boolean } {
  return rows.length > limit ? { rows: rows.slice(0, limit), truncated: true } : { rows, truncated: false };
}

/**
 * Overrides in the order they win (Q-44, core byPriority reversed): the newest `created_at` first; of the same instant the greater id,
 * then the greater user id. The rows are read in the worker's order (`created_at DESC, id`), whose ties put the loser first.
 */
export function inWinningOrder(rows: readonly OverrideRecord[]): OverrideRecord[] {
  const desc = (x: string, y: string): number => (x < y ? 1 : x > y ? -1 : 0);
  return [...rows].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || desc(x.id, y.id) || desc(x.userId, y.userId));
}

/** A write must not be judged on a cut window: a range touched by more than `limit` overrides is refused (409), never decided. */
export function refuseTruncated(truncated: boolean, limit: number, field?: string): void {
  if (!truncated) return;
  throw new ApiError('invalid_state', `more than ${limit} overrides touch the range: it cannot be judged, use a shorter range`, field === undefined ? {} : { field });
}

/** A timeline answer holds at most `max` segments per layer (the list of the contract); more is a range to ask in parts. */
export function refuseLongTimeline(layers: readonly { readonly segments: readonly unknown[] }[], max: number): void {
  if (layers.some((l) => l.segments.length > max)) {
    throw new ApiError('validation_failed', `the range holds more than ${max} segments of a layer; ask a shorter one`, { field: 'query.to' });
  }
}

// ---- answers of the contract ----------------------------------------------------------------------------------------------------

const iso = (ms: number): string => new Date(ms).toISOString();

/** The contract has one restriction record per layer (TODO-contracts: a list); the first one of the engine's shape is shown. */
function restrictionAnswer(stored: unknown): Record<string, string> | null {
  if (!Array.isArray(stored)) return null;
  for (const item of stored as unknown[]) {
    const r = readRestriction(item);
    if (r !== null) return { type: r.type, from: r.from, to: r.to };
  }
  return null;
}

function layerAnswer(l: LayerRecord): z.input<typeof Schedule>['layers'][number] {
  return { id: l.id, kind: l.kind, rotation_days: l.rotationDays, members: [...l.members], offset_days: l.offsetDays, restrictions: restrictionAnswer(l.restrictions) };
}

export function scheduleAnswer(rec: ScheduleRecord): z.input<typeof Schedule> {
  return {
    id: rec.id,
    name: rec.name,
    team: rec.team,
    timezone: rec.timezone,
    anchor_date: rec.anchorDate,
    handoff_dow: rec.handoffDow,
    // the column is a time; the API writes whole minutes only
    handoff_time: rec.handoffTime.slice(0, 5),
    layers: rec.layers.map(layerAnswer),
  };
}

export function segmentAnswer(s: Segment): z.input<typeof TimelineSegment> {
  return { user_id: s.userId, ...(s.nobody === undefined ? {} : { nobody: s.nobody }), starts_at: iso(s.start), ends_at: iso(s.end), source: s.source };
}

export function overrideItem(o: OverrideRecord): z.input<typeof OverrideItem> {
  return {
    id: o.id,
    schedule_id: o.scheduleId,
    user_id: o.userId,
    starts_at: o.startsAt.toISOString(),
    ends_at: o.endsAt.toISOString(),
    kind: o.kind,
    created_by: o.createdBy,
    created_at: o.createdAt.toISOString(),
    swap_request_id: o.swapId,
  };
}

export function swapAnswer(s: SwapRecord): { id: string; schedule_id: string; from_user_id: string; to_user_id: string; starts_at: string; ends_at: string; status: 'pending' | 'accepted' } {
  // The contract knows pending and accepted only; the API never writes the other statuses (declined, cancelled, expired) yet.
  if (s.status !== 'pending' && s.status !== 'accepted') throw new StoredDataError('swap_requests.status: not shown by the contract');
  return {
    id: s.id,
    schedule_id: s.scheduleId,
    from_user_id: s.fromUserId,
    to_user_id: s.toUserId,
    starts_at: s.startsAt.toISOString(),
    ends_at: s.endsAt.toISOString(),
    status: s.status,
  };
}

// ---- requests to stored rows and to core ----------------------------------------------------------------------------------------

/** Paths of core issues in the words of the request: `layers[0].rotationDays` -> `body.layers[0].rotation_days`. */
export function requestField(corePath: string): string {
  const snake = corePath.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return `body.${snake.replace(/\.restrictions\[\d+\]$/, '.restrictions')}`;
}

/**
 * A layer restriction of the request (one record in the contract, TODO-contracts: a list) as stored: a list of exactly
 * `{type: 'critical_only', from, to}`. Any other shape is refused here; whether the times are usable is core's (validateSchedule).
 */
export function storedRestrictions(raw: Readonly<Record<string, unknown>> | null, field: string): Readonly<Record<string, string>>[] | null {
  if (raw === null) return null;
  const r = shapedRestriction(raw);
  if (r === null) throw new ApiError('validation_failed', 'a restriction is {type: "critical_only", from: "HH:MM", to: "HH:MM"}', { field });
  return [{ type: r.type, from: r.from, to: r.to }];
}

/** The first issue of core as an error of the request. Unknown people, schedules and channels are input errors too. */
export function issueError(issues: readonly Issue[], field: (path: string) => string): ApiError | null {
  const first = issues[0];
  if (first === undefined) return null;
  return new ApiError('validation_failed', `not accepted: ${first.code}`, { field: field(first.path) });
}

// ---- policies -------------------------------------------------------------------------------------------------------------------

type ContractTarget = z.output<typeof Target>;
type TargetAnswer = z.input<typeof Target>;

/** A target as stored (the contract shape): a schedule without a layer is its primary layer, as the worker reads it. */
export function coreTarget(t: ContractTarget): CoreTarget {
  if (t.type === 'user') return { type: 'user', userId: t.id };
  if (t.type === 'channel') return { type: 'channel', channelId: t.id };
  return { type: 'schedule', scheduleId: t.id, layer: t.layer ?? 'primary' };
}

export function targetAnswer(t: CoreTarget): TargetAnswer {
  if (t.type === 'user') return { type: 'user', id: t.userId };
  if (t.type === 'channel') return { type: 'channel', id: t.channelId };
  return { type: 'schedule', id: t.scheduleId, layer: t.layer };
}

/** What is stored for a target: the contract shape, `layer` only when it was sent. */
export function storedTarget(t: ContractTarget): Readonly<Record<string, string>> {
  return t.type === 'schedule' && t.layer !== undefined ? { type: t.type, id: t.id, layer: t.layer } : { type: t.type, id: t.id };
}

export interface PolicyInput {
  readonly repeatTimes: number;
  readonly steps: readonly { readonly delayMin: number; readonly targets: readonly ContractTarget[] }[];
}

export function corePolicy(id: string, version: number, input: PolicyInput): CorePolicy {
  return { id, version, repeatTimes: input.repeatTimes, levels: input.steps.map((s) => ({ delayMin: s.delayMin, targets: s.targets.map(coreTarget) })) };
}

/** Paths of validatePolicy in the words of the request: `levels[1].targets[0].userId` -> `body.steps[1].targets[0].id`. */
export function policyField(corePath: string): string {
  const path = corePath
    .replace(/^levels/, 'steps')
    .replace(/\.(userId|channelId|scheduleId)$/, '.id')
    .replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return `body.${path}`;
}

/** Codes of validatePolicy about references that may have gone stale since the policy was stored (a person left, a schedule went). */
export const STALE_REFERENCE_CODES: ReadonlySet<string> = new Set(['unknown_user', 'unknown_channel', 'unknown_schedule', 'unknown_layer']);

/** The ids every kind of target names, to look them up. */
export function referencedIds(steps: PolicyInput['steps']): { users: string[]; channels: string[]; schedules: string[] } {
  const all = steps.flatMap((s) => s.targets);
  const of = (type: ContractTarget['type']): string[] => [...new Set(all.filter((t) => t.type === type).map((t) => t.id))];
  return { users: of('user'), channels: of('channel'), schedules: of('schedule') };
}

/** A duplicate binding (the database refuses it with a bare conflict): its index, or -1. */
export function duplicateBinding(bindings: readonly BindingRecord[]): number {
  const seen = new Set<string>();
  for (const [i, b] of bindings.entries()) {
    const key = JSON.stringify([b.serviceId, b.checkKind, b.severity]);
    if (seen.has(key)) return i;
    seen.add(key);
  }
  return -1;
}

/** A stored target in the contract shape; anything else is a defect of the server (only this API writes the column). */
export function parseStoredTarget(stored: unknown): ContractTarget {
  const parsed = Target.safeParse(stored);
  if (!parsed.success) throw new StoredDataError('policy_steps.targets: an element of an unknown shape');
  return parsed.data;
}

const StoredCheckKind = CheckKind.nullable();
const StoredSeverity = Severity.nullable();

function bindingAnswer(b: BindingRecord): z.input<typeof Policy>['bindings'][number] {
  const kind = StoredCheckKind.safeParse(b.checkKind);
  const severity = StoredSeverity.safeParse(b.severity);
  if (!kind.success || !severity.success) throw new StoredDataError('policy_bindings: a value of an unknown kind');
  return { service_id: b.serviceId, check_kind: kind.data, severity: severity.data };
}

/** The policy of the contract; `bindings` may be narrowed for a caller limited to some environments. */
export function policyAnswer(p: PolicyRecord, bindings: readonly BindingRecord[] = p.bindings): z.input<typeof Policy> {
  return {
    id: p.id,
    version: p.version,
    name: p.name,
    repeat_times: p.repeatTimes,
    repeat_pause_min: p.repeatPauseMin,
    steps: p.steps.map((s) => ({ position: s.position, delay_min: s.delayMin, targets: storedTargets(s.targets).map((t) => targetAnswer(coreTarget(parseStoredTarget(t)))) })),
    bindings: bindings.map(bindingAnswer),
  };
}

/** The jsonb targets column must be a list (CHECK of the column); anything else is a defect of the server. */
export function storedTargets(stored: unknown): unknown[] {
  if (!Array.isArray(stored)) throw new StoredDataError('policy_steps.targets: not a list');
  return stored as unknown[];
}

// ---- simulation -----------------------------------------------------------------------------------------------------------------

export function recipientAnswer(r: CoreRecipient): RecipientAnswer {
  if (r.type === 'channel') return { type: 'channel', channel_id: r.channelId };
  if (r.type === 'nobody') return { type: 'nobody', schedule_id: r.scheduleId, layer: r.layer, reason: r.reason };
  return {
    type: 'user',
    user_id: r.userId,
    via: r.via === null ? null : { schedule_id: r.via.scheduleId, layer: r.via.layer },
    muted: r.muted,
    ...(r.fallback === undefined ? {} : { fallback: { to: r.fallback.to, reason: r.fallback.reason } }),
  };
}

export function warningAnswer(w: ResolveWarning): OnCallWarningAnswer {
  if (w.code === 'ignored_entries') return { code: w.code, schedule_id: w.scheduleId, paths: [...w.paths] };
  if (w.code === 'primary_equals_reserve') return { code: w.code, schedule_id: w.scheduleId, user_id: w.userId };
  if (w.code === 'members_truncated') return { code: w.code, schedule_id: w.scheduleId };
  return { code: w.code };
}

/**
 * The people paged instead of a step whose every direct target left the company, as the worker pages them (apps/worker escalation
 * resolver.ts adminsInstead): the admins with the fallback marker, reason all_on_vacation; an explicit nobody when there is no admin.
 */
export function adminsInstead(admins: readonly string[], max: number): { recipients: CoreRecipient[]; warnings: ResolveWarning[] } {
  const ids = [...new Set(admins)];
  const recipients: CoreRecipient[] = ids.slice(0, max).map((userId) => ({ type: 'user', userId, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }));
  if (recipients.length === 0) recipients.push({ type: 'nobody', scheduleId: null, layer: null, reason: 'no_targets' });
  return { recipients, warnings: ids.length > max ? [{ code: 'admins_truncated' }] : [] };
}

