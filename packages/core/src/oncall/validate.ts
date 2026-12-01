import type { Policy } from './escalation.ts';
import { isValidTimeZone, parseClock, parseDate } from './time.ts';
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

export function validatePolicy(policy: Policy, ctx: ValidationContext): Issue[] {
  const issues: Issue[] = [];
  const add = (path: string, code: string): void => {
    issues.push({ path, code });
  };
  if (!Number.isInteger(policy.repeatTimes) || policy.repeatTimes < 0) add('repeatTimes', 'repeat_times_invalid');
  if (policy.levels.length === 0) add('levels', 'no_levels');
  policy.levels.forEach((lv, i) => {
    const p = `levels[${i}]`;
    if (!Number.isInteger(lv.delayMin) || lv.delayMin < MIN_DELAY_MIN || lv.delayMin > MAX_DELAY_MIN) add(`${p}.delayMin`, 'delay_out_of_range');
    if (lv.targets.length === 0) add(`${p}.targets`, 'no_targets');
    lv.targets.forEach((t, j) => {
      const tp = `${p}.targets[${j}]`;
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
  const issues: Issue[] = [];
  const add = (path: string, code: string): void => {
    issues.push({ path, code });
  };
  if (!isValidTimeZone(s.timezone)) add('timezone', 'bad_timezone');
  if (!Number.isInteger(s.handoffDow) || s.handoffDow < 0 || s.handoffDow > 6) add('handoffDow', 'bad_handoff_day');
  if (parseClock(s.handoffTime) === null) add('handoffTime', 'bad_handoff_time');
  if (s.anchorDate !== undefined && parseDate(s.anchorDate) === null) add('anchorDate', 'bad_anchor_date');
  if (s.layers.length === 0) add('layers', 'no_layers');
  const seen = new Set<string>();
  s.layers.forEach((l, i) => {
    const p = `layers[${i}]`;
    if (seen.has(l.kind)) add(`${p}.kind`, 'duplicate_layer_kind');
    seen.add(l.kind);
    if (!Number.isInteger(l.rotationDays) || l.rotationDays < 1) add(`${p}.rotationDays`, 'bad_rotation_days');
    if (!Number.isInteger(l.offsetDays)) add(`${p}.offsetDays`, 'bad_offset_days');
    if (l.members.length === 0) add(`${p}.members`, 'no_members');
    l.members.forEach((u, j) => {
      if (!ctx.userIds.has(u)) add(`${p}.members[${j}]`, 'unknown_user');
    });
    (l.restrictions ?? []).forEach((r, j) => {
      const f = parseClock(r.from);
      const e = parseClock(r.to, true);
      if (f === null || e === null || f === e) add(`${p}.restrictions[${j}]`, 'bad_restriction');
    });
  });
  s.overrides.forEach((o, i) => {
    if (!(o.endsAt > o.startsAt)) add(`overrides[${i}]`, 'bad_range');
    if (!ctx.userIds.has(o.userId)) add(`overrides[${i}].userId`, 'unknown_user');
  });
  s.vacations.forEach((v, i) => {
    if (!(v.endsAt > v.startsAt)) add(`vacations[${i}]`, 'bad_range');
    if (!ctx.userIds.has(v.userId)) add(`vacations[${i}].userId`, 'unknown_user');
  });
  return issues;
}
