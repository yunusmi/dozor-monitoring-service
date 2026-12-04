import {
  MAX_DELAY_MIN,
  MAX_LEVELS,
  MAX_MEMBERS,
  MAX_OVERRIDES,
  MAX_REPEAT_PAUSE_MIN,
  MAX_REPEAT_TIMES,
  MAX_RESTRICTIONS,
  MAX_TARGETS_PER_LEVEL,
  MAX_VACATIONS,
  MIN_DELAY_MIN,
  isId,
  isInstant,
  isLayerKind,
  isSpan,
  list,
  scheduleConfigProblems,
  usableRestriction,
  validOffsetDays,
  validRotationDays,
} from './config.ts';
import { isSnapshotId, snapshotPolicy } from './escalation.ts';
import type { Policy, Target } from './escalation.ts';
import { OnCallError } from './errors.ts';
import { isIntIn } from './time.ts';
import type { Schedule } from './types.ts';

/** `code` is an i18n key suffix (`oncall.validation.<code>`); `path` points into the validated object. */
export interface Issue {
  readonly path: string;
  readonly code: string;
}

export interface ValidationContext {
  readonly userIds: ReadonlySet<string>;
  /** Schedule id -> kinds of its layers. */
  readonly schedules: ReadonlyMap<string, ReadonlySet<'primary' | 'secondary'>>;
  readonly channelIds: ReadonlySet<string>;
}

function targetKey(t: Target): string {
  return t.type === 'user' ? `u:${t.userId}` : t.type === 'channel' ? `c:${t.channelId}` : `s:${t.scheduleId}:${t.layer}`;
}

/** Non-last levels need a delay of 1..1440 minutes; the last one needs none (0 is what R2 stores) but must stay within 0..1440. */
export function validatePolicy(policy: Policy, ctx: ValidationContext): Issue[] {
  const issues: Issue[] = [];
  const add = (path: string, code: string): void => {
    issues.push({ path, code });
  };
  // The same id rules and size bound as the copy an incident takes when it opens (see `snapshotPolicy`): a policy that passes
  // here never fails there. If it does fail there anyway, T-050 refuses to open the incident and reports it.
  if (!isSnapshotId(policy.id)) add('id', 'bad_id');
  if (!isIntIn(policy.version, 0, Number.MAX_SAFE_INTEGER)) add('version', 'bad_version');
  if (!isIntIn(policy.repeatTimes, 0, MAX_REPEAT_TIMES)) add('repeatTimes', 'repeat_times_invalid');
  if (policy.levels.length === 0) add('levels', 'no_levels');
  if (policy.levels.length > MAX_LEVELS) add('levels', 'too_many_levels');
  policy.levels.slice(0, MAX_LEVELS).forEach((lv, i) => {
    const p = `levels[${i}]`;
    const last = i === policy.levels.length - 1;
    const min = last ? 0 : MIN_DELAY_MIN;
    if (!isIntIn(lv.delayMin, min, MAX_DELAY_MIN)) add(`${p}.delayMin`, 'delay_out_of_range');
    if (lv.targets.length === 0) add(`${p}.targets`, 'no_targets');
    if (lv.targets.length > MAX_TARGETS_PER_LEVEL) add(`${p}.targets`, 'too_many_targets');
    const seen = new Set<string>();
    lv.targets.slice(0, MAX_TARGETS_PER_LEVEL).forEach((t: Target | null, j) => {
      const tp = `${p}.targets[${j}]`;
      if (t === null || typeof t !== 'object') {
        add(`${tp}.type`, 'bad_target_type');
        return;
      }
      const key = targetKey(t);
      if (seen.has(key)) add(tp, 'duplicate_target');
      seen.add(key);
      if (t.type === 'user') {
        if (!isSnapshotId(t.userId)) add(`${tp}.userId`, 'bad_id');
        if (!ctx.userIds.has(t.userId)) add(`${tp}.userId`, 'unknown_user');
      } else if (t.type === 'channel') {
        if (!isSnapshotId(t.channelId)) add(`${tp}.channelId`, 'bad_id');
        if (!ctx.channelIds.has(t.channelId)) add(`${tp}.channelId`, 'unknown_channel');
      } else if (t.type !== 'schedule') {
        add(`${tp}.type`, 'bad_target_type');
      } else {
        if (!isSnapshotId(t.scheduleId)) add(`${tp}.scheduleId`, 'bad_id');
        const kinds = ctx.schedules.get(t.scheduleId);
        if (!kinds) add(`${tp}.scheduleId`, 'unknown_schedule');
        else if (!kinds.has(t.layer)) add(`${tp}.layer`, 'unknown_layer');
      }
    });
  });
  // Only the bound is left to check once the parts are sound; the largest pause makes the text longest.
  if (issues.length === 0) {
    try {
      snapshotPolicy(policy, { repeatPauseMin: MAX_REPEAT_PAUSE_MIN });
    } catch (e) {
      if (!(e instanceof OnCallError) || e.code !== 'invalid_policy') throw e;
      // Whatever the copy refuses (sparse in-memory arrays included) is an issue at the field it names, never a throw.
      if (e.field === 'size') add('levels', 'snapshot_too_large');
      else add(e.field, 'invalid_policy');
    }
  }
  return issues;
}

export function validateSchedule(s: Schedule, ctx: Pick<ValidationContext, 'userIds'>): Issue[] {
  const issues: Issue[] = scheduleConfigProblems(s);
  const add = (path: string, code: string): void => {
    issues.push({ path, code });
  };
  const layers = list(s.layers);
  if (layers.length === 0) add('layers', 'no_layers');
  const seen = new Set<string>();
  layers.forEach((l, i) => {
    const p = `layers[${i}]`;
    if (!isLayerKind(l.kind)) add(`${p}.kind`, 'bad_layer_kind');
    else if (seen.has(l.kind)) add(`${p}.kind`, 'duplicate_layer_kind');
    seen.add(l.kind);
    if (!validRotationDays(l)) add(`${p}.rotationDays`, 'bad_rotation_days');
    if (!validOffsetDays(l)) add(`${p}.offsetDays`, 'bad_offset_days');
    const members = list(l.members);
    if (members.length === 0) add(`${p}.members`, 'no_members');
    if (members.length > MAX_MEMBERS) add(`${p}.members`, 'too_many_members');
    members.slice(0, MAX_MEMBERS).forEach((u, j) => {
      if (!ctx.userIds.has(u)) add(`${p}.members[${j}]`, 'unknown_user');
    });
    const restrictions = list(l.restrictions);
    if (restrictions.length > MAX_RESTRICTIONS) add(`${p}.restrictions`, 'too_many_restrictions');
    restrictions.slice(0, MAX_RESTRICTIONS).forEach((r, j) => {
      if (!usableRestriction(r)) add(`${p}.restrictions[${j}]`, 'bad_restriction');
    });
  });
  const overrides = list(s.overrides);
  if (overrides.length > MAX_OVERRIDES) add('overrides', 'too_many_overrides');
  const ids = new Set<string>();
  overrides.slice(0, MAX_OVERRIDES).forEach((o, i) => {
    if (o.kind !== 'manual' && o.kind !== 'swap') add(`overrides[${i}].kind`, 'bad_override_kind');
    if (!isId(o.id)) add(`overrides[${i}].id`, 'bad_id');
    if (ids.has(o.id)) add(`overrides[${i}].id`, 'duplicate_id');
    ids.add(o.id);
    if (!isSpan(o)) add(`overrides[${i}]`, 'bad_range');
    if (!ctx.userIds.has(o.userId)) add(`overrides[${i}].userId`, 'unknown_user');
    if (!isInstant(o.createdAt)) add(`overrides[${i}].createdAt`, 'bad_created_at');
  });
  const vacations = list(s.vacations);
  if (vacations.length > MAX_VACATIONS) add('vacations', 'too_many_vacations');
  vacations.slice(0, MAX_VACATIONS).forEach((v, i) => {
    if (!isSpan(v)) add(`vacations[${i}]`, 'bad_range');
    if (!ctx.userIds.has(v.userId)) add(`vacations[${i}].userId`, 'unknown_user');
  });
  return issues;
}
