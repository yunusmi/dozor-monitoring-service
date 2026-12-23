// Pure rules of the on-call module: stored rows to core/oncall and to the answers of the contract, requests to stored rows, and the
// issues of core to errors of the API. Who is on call and when is never computed here: that is @dozor/core/oncall.
import type { z } from 'zod';
import {
  MAX_INSTANT,
  MAX_REPORTED_PATHS,
  MAX_RESTRICTIONS,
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
import { type Policy, type Recipient, type StepWarning, Target } from '@dozor/contracts/policies';
import type { LayerInput, LayerSettingsVersion, OverrideItem, ScheduleView, SwapRequest, TimelineSegment, TimelineWarning } from '@dozor/contracts/oncall';
import { ApiError } from '../../app/index.ts';
import type { BindingRecord, LayerRecord, OverrideRecord, PolicyRecord, ScheduleRecord, SwapRecord } from './store.ts';
import { StoredDataError } from './store.ts';

type TimelineWarningAnswer = z.input<typeof TimelineWarning>;
type StepWarningAnswer = z.input<typeof StepWarning>;
type RecipientAnswer = z.input<typeof Recipient>;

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

/** The warning core gives when it skipped stored entries (paths only, never values); the same in the timeline and a simulated step. */
export type IgnoredEntries = Extract<TimelineWarningAnswer, { code: 'ignored_entries' }>;
/** More overrides touch a question than core is given; the same in the timeline and a simulated step. */
export type OverridesTruncated = Extract<TimelineWarningAnswer, { code: 'overrides_truncated' }>;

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
export function truncatedWarning(scheduleId: string, limit: number): OverridesTruncated {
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

/** Whether core applies a restriction (its usableRestriction is not exported): a one-layer schedule holding it alone reports nothing. */
function appliedByCore(r: Restriction): boolean {
  const probe: CoreSchedule = {
    id: 'probe',
    timezone: 'UTC',
    handoffDow: 1,
    handoffTime: '00:00',
    anchorDate: '2030-01-07',
    rules: { samePersonBothLayers: 'forbid' },
    layers: [{ kind: 'primary', rotationDays: 1, members: [], offsetDays: 0, restrictions: [r] }],
    overrides: [],
    vacations: [],
  };
  return ignoredEntries(probe).length === 0;
}

/**
 * The restrictions of a stored layer that the engine applies, in stored order: of the first MAX_RESTRICTIONS elements those of its shape
 * and with usable times (the others are skipped by core and reported as ignored_entries by the timeline). The worker reads them alike.
 */
export function appliedRestrictions(stored: unknown): Restriction[] {
  if (!Array.isArray(stored)) return [];
  return (stored as unknown[])
    .slice(0, MAX_RESTRICTIONS)
    .map(readRestriction)
    .filter((r): r is Restriction => r !== null && appliedByCore(r));
}

type LayerAnswer = z.input<typeof ScheduleView>['layers'][number];

function layerAnswer(l: LayerRecord): LayerAnswer {
  const list = appliedRestrictions(l.restrictions).map((r) => ({ type: r.type, from: r.from, to: r.to }));
  return {
    id: l.id,
    kind: l.kind,
    rotation_days: l.rotationDays,
    members: [...l.members],
    offset_days: l.offsetDays,
    // the one record of the contract before T-261: the first of the list
    restrictions: list[0] ?? null,
    restriction_list: list,
  };
}

export function scheduleAnswer(rec: ScheduleRecord): z.input<typeof ScheduleView> {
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

export function swapAnswer(s: SwapRecord): z.input<typeof SwapRequest> {
  return {
    id: s.id,
    schedule_id: s.scheduleId,
    from_user_id: s.fromUserId,
    to_user_id: s.toUserId,
    starts_at: s.startsAt.toISOString(),
    ends_at: s.endsAt.toISOString(),
    status: s.status,
    created_at: s.createdAt.toISOString(),
    decided_at: s.decidedAt === null ? null : s.decidedAt.toISOString(),
  };
}

// ---- requests to stored rows and to core ----------------------------------------------------------------------------------------

/**
 * Paths of core issues in the words of the request: `layers[0].rotationDays` -> `body.layers[0].rotation_days`. A restriction element
 * keeps its index where the request sent a list (`listed`: the indexes of those layers); a layer that sent the one record of before has
 * no index to name, so the field is the record.
 */
export function requestField(corePath: string, listed: ReadonlySet<number> = new Set()): string {
  const snake = corePath.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const element = /^layers\[(\d+)\]\.restrictions\[\d+\]$/.exec(snake);
  if (element !== null && listed.has(Number(element[1]))) return `body.${snake}`;
  return `body.${snake.replace(/\.restrictions\[\d+\]$/, '.restrictions')}`;
}

type RestrictionsInput = z.output<typeof LayerInput>['restrictions'];

/**
 * The restrictions of a layer of the request as stored: a list of exactly `{type: 'critical_only', from, to}`, null for none (also for
 * an empty list). The one record of before must have that shape too (the contract lets any record through); a list element has it by
 * the contract. Whether the times are usable is core's (validateSchedule).
 */
export function storedRestrictions(raw: RestrictionsInput, field: string): Readonly<Record<string, string>>[] | null {
  if (raw === null) return null;
  const items: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
  const out: Record<string, string>[] = [];
  for (const [i, item] of items.entries()) {
    const r = shapedRestriction(item);
    const at = Array.isArray(raw) ? `${field}[${i}]` : field;
    if (r === null) throw new ApiError('validation_failed', 'a restriction is {type: "critical_only", from: "HH:MM", to: "HH:MM"}', { field: at });
    out.push({ type: r.type, from: r.from, to: r.to });
  }
  return out.length === 0 ? null : out;
}

type SettingsVersion = z.output<typeof LayerSettingsVersion>;

/**
 * The version of the settings of a layer (T-387): the stored layer still has the shift length, the lag and the restrictions the client
 * read. Restrictions are compared as the client saw them, the `restriction_list` of the answer (what core applies, in stored order):
 * a stored element core skips was never shown, so it is not part of the version.
 */
export function sameSettings(layer: LayerRecord, expected: SettingsVersion): boolean {
  if (layer.rotationDays !== expected.rotation_days || layer.offsetDays !== expected.offset_days) return false;
  const applied = appliedRestrictions(layer.restrictions);
  return (
    applied.length === expected.restrictions.length &&
    applied.every((r, i) => {
      const e = expected.restrictions[i];
      return e !== undefined && e.type === r.type && e.from === r.from && e.to === r.to;
    })
  );
}

/**
 * The field of `PUT .../layers/{kind}/settings` an issue of core names, for the layer at `index` of the checked schedule:
 * `layers[i].rotationDays` -> `body.rotation_days`, `layers[i].restrictions[j]` -> `body.restrictions[j]`; null for any other path
 * (another layer, the members, the schedule-level fields: not what this request changes).
 */
export function settingsField(corePath: string, index: number): string | null {
  const prefix = `layers[${String(index)}].`;
  if (!corePath.startsWith(prefix)) return null;
  const rest = corePath.slice(prefix.length);
  if (rest === 'rotationDays') return 'body.rotation_days';
  if (rest === 'offsetDays') return 'body.offset_days';
  if (rest === 'restrictions') return 'body.restrictions';
  const element = /^restrictions\[(\d{1,2})\]$/.exec(rest);
  return element === null ? null : `body.restrictions[${element[1] ?? ''}]`;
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

export function warningAnswer(w: ResolveWarning): StepWarningAnswer {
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

