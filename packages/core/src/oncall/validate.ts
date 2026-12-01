import { MAX_LEVELS, MAX_MEMBERS, MAX_REPEAT_TIMES, MAX_ROTATION_DAYS, MAX_TARGETS_PER_LEVEL, scheduleConfigProblems } from './config.ts';
import type { Policy, Target } from './escalation.ts';
import { parseClock } from './time.ts';
import type { Schedule } from './types.ts';

export const MIN_DELAY_MIN = 1;
export const MAX_DELAY_MIN = 1440;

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
  if (!Number.isInteger(policy.repeatTimes) || policy.repeatTimes < 0 || policy.repeatTimes > MAX_REPEAT_TIMES) add('repeatTimes', 'repeat_times_invalid');
  if (policy.levels.length === 0) add('levels', 'no_levels');
  if (policy.levels.length > MAX_LEVELS) add('levels', 'too_many_levels');
  policy.levels.forEach((lv, i) => {
    const p = `levels[${i}]`;
    const last = i === policy.levels.length - 1;
    const min = last ? 0 : MIN_DELAY_MIN;
    if (!Number.isInteger(lv.delayMin) || lv.delayMin < min || lv.delayMin > MAX_DELAY_MIN) add(`${p}.delayMin`, 'delay_out_of_range');
    if (lv.targets.length === 0) add(`${p}.targets`, 'no_targets');
    if (lv.targets.length > MAX_TARGETS_PER_LEVEL) add(`${p}.targets`, 'too_many_targets');
    const seen = new Set<string>();
    lv.targets.forEach((t, j) => {
      const tp = `${p}.targets[${j}]`;
      const key = targetKey(t);
      if (seen.has(key)) add(tp, 'duplicate_target');
      seen.add(key);
      if (t.type === 'user') {
        if (!ctx.userIds.has(t.userId)) add(`${tp}.userId`, 'unknown_user');
      } else if (t.type === 'channel') {
        if (!ctx.channelIds.has(t.channelId)) add(`${tp}.channelId`, 'unknown_channel');
      } else {
        const kinds = ctx.schedules.get(t.scheduleId);
        if (!kinds) add(`${tp}.scheduleId`, 'unknown_schedule');
        else if (!kinds.has(t.layer)) add(`${tp}.layer`, 'unknown_layer');
      }
    });
  });
  return issues;
}

export function validateSchedule(s: Schedule, ctx: Pick<ValidationContext, 'userIds'>): Issue[] {
  const issues: Issue[] = [...scheduleConfigProblems(s)];
  const add = (path: string, code: string): void => {
    issues.push({ path, code });
  };
  if (s.layers.length === 0) add('layers', 'no_layers');
  const seen = new Set<string>();
  const membersByKind = new Map<string, ReadonlySet<string>>();
  s.layers.forEach((l, i) => {
    const p = `layers[${i}]`;
    if (seen.has(l.kind)) add(`${p}.kind`, 'duplicate_layer_kind');
    seen.add(l.kind);
    membersByKind.set(l.kind, new Set(l.members));
    if (!Number.isInteger(l.rotationDays) || l.rotationDays < 1 || l.rotationDays > MAX_ROTATION_DAYS) add(`${p}.rotationDays`, 'bad_rotation_days');
    if (!Number.isInteger(l.offsetDays)) add(`${p}.offsetDays`, 'bad_offset_days');
    if (l.members.length === 0) add(`${p}.members`, 'no_members');
    if (l.members.length > MAX_MEMBERS) add(`${p}.members`, 'too_many_members');
    l.members.forEach((u, j) => {
      if (!ctx.userIds.has(u)) add(`${p}.members[${j}]`, 'unknown_user');
    });
    (l.restrictions ?? []).forEach((r, j) => {
      const f = parseClock(r.from);
      const e = parseClock(r.to, true);
      if (f === null || e === null || f === e) add(`${p}.restrictions[${j}]`, 'bad_restriction');
    });
  });
  const primary = membersByKind.get('primary');
  const reserve = membersByKind.get('secondary');
  if (s.rules.samePersonBothLayers === 'forbid' && primary && reserve && [...primary].some((u) => reserve.has(u))) add('layers', 'person_in_both_layers');
  s.overrides.forEach((o, i) => {
    if (!(o.endsAt > o.startsAt)) add(`overrides[${i}]`, 'bad_range');
    if (!ctx.userIds.has(o.userId)) add(`overrides[${i}].userId`, 'unknown_user');
    if (!Number.isFinite(o.createdAt)) add(`overrides[${i}].createdAt`, 'bad_created_at');
  });
  s.vacations.forEach((v, i) => {
    if (!(v.endsAt > v.startsAt)) add(`vacations[${i}]`, 'bad_range');
    if (!ctx.userIds.has(v.userId)) add(`vacations[${i}].userId`, 'unknown_user');
  });
  return issues;
}
