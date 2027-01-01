// Rows of the on-call tables as core/oncall reads them. Pure: the resolver reads the rows, this file converts them.
//
// - same_person_both_layers is the rule of Q-40 (false = 'forbid').
// - handoff_time and anchor_date are read as text (never as a Date of the process zone).
// - A member listed in a layer who is no longer a member of the company is on vacation for the whole question: core skips them and the
//   next member covers that piece, so the rotation does not shift (Q-40: a cover does not shift the rotation). When nobody is left,
//   core says "nobody" and the admins are paged (Q-40).
// - Restrictions: the stored shape is a list of `{type: 'critical_only', from, to}` (packages/database ops fixture). An element of
//   another shape is dropped and reported; a column that is not a list mutes nothing and is reported. Both err towards paging.
import type { Layer, Override, Restriction, Schedule, Vacation } from '@dozor/core/oncall';
import { DAY, MAX_INSTANT, MAX_VACATIONS } from '@dozor/core/oncall';

/**
 * The bound of every read of the calendar (T-263), as in the API: core takes at most MAX_VACATIONS per schedule, and the API keeps fewer
 * than that within 731 days of any vacation, so a read of an instant or a day never reaches it.
 */
export const VACATIONS_READ_LIMIT = MAX_VACATIONS;

type Row = Readonly<Record<string, unknown>>;

export interface ScheduleRows {
  readonly vacations?: readonly Row[];
  readonly schedule: Row;
  readonly layers: readonly Row[];
  readonly overrides: readonly Row[];
}

export interface ConvertedSchedule {
  /** null: the schedule cannot be read at all (it is then unknown to core, and its targets page the admins). */
  readonly schedule: Schedule | null;
  /** What could not be read and was left out (paths), to be reported. */
  readonly problems: readonly string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : Number.NaN);
const instant = (value: unknown): number => (value instanceof Date ? value.getTime() : Number.NaN);

function restrictionsOf(stored: unknown, path: string, problems: string[]): Restriction[] {
  if (stored === null || stored === undefined) return [];
  if (!Array.isArray(stored)) {
    problems.push(`${path}.restrictions`);
    return [];
  }
  const out: Restriction[] = [];
  stored.forEach((item: unknown, i) => {
    if (item !== null && typeof item === 'object') {
      const r = item as Readonly<Record<string, unknown>>;
      if (r['type'] === 'critical_only' && typeof r['from'] === 'string' && typeof r['to'] === 'string') {
        out.push({ type: 'critical_only', from: r['from'], to: r['to'] });
        return;
      }
    }
    problems.push(`${path}.restrictions[${i}]`);
  });
  return out;
}

/**
 * One schedule for a question at `at`. `members`: the user ids that are members of the company now. The vacations of the members who
 * left cover [at - 1 day, at + 1 day] (inside the instants core accepts).
 */
export function toCoreSchedule(rows: ScheduleRows, members: ReadonlySet<string>, at: number): ConvertedSchedule {
  const problems: string[] = [];
  const s = rows.schedule;
  const layers: Layer[] = [];
  rows.layers.forEach((row, i) => {
    const kind = row['kind'];
    // A layer of an unknown kind is left out (reported): its slot is then nobody and the admins are paged, never a guess.
    if (kind !== 'primary' && kind !== 'secondary') {
      problems.push(`layers[${i}].kind`);
      return;
    }
    const restrictions = restrictionsOf(row['restrictions'], `layers[${i}]`, problems);
    layers.push({
      kind,
      rotationDays: count(row['rotation_days']),
      members: strings(row['members']),
      offsetDays: count(row['offset_days']),
      ...(restrictions.length > 0 ? { restrictions } : {}),
    });
  });
  const overrides: Override[] = [];
  rows.overrides.forEach((row, i) => {
    const kind = row['kind'];
    if (kind !== 'manual' && kind !== 'swap') {
      problems.push(`overrides[${i}].kind`);
      return;
    }
    const createdBy = row['created_by'];
    overrides.push({
      id: text(row['id']),
      kind,
      createdAt: instant(row['created_at']),
      userId: text(row['user_id']),
      startsAt: instant(row['starts_at']),
      endsAt: instant(row['ends_at']),
      ...(typeof createdBy === 'string' ? { createdBy } : {}),
    });
  });
  const listed = new Set(layers.flatMap((l) => l.members));
  const from = Math.max(0, at - DAY);
  const to = Math.min(MAX_INSTANT, at + DAY);
  const vacations: Vacation[] = [...listed].filter((userId) => !members.has(userId)).map((userId) => ({ userId, startsAt: from, endsAt: to }));
  const relevant = new Set([...listed, ...overrides.map((o) => o.userId)]);
  for (const row of rows.vacations ?? []) {
    const userId = text(row['user_id']);
    if (relevant.has(userId)) vacations.push({ userId, startsAt: instant(row['starts_at']), endsAt: instant(row['ends_at']) });
  }
  const same = s['same_person_both_layers'];
  // Q-40: false is 'forbid'. A value that is not a boolean is no rule: the schedule is not used (its targets page the admins).
  if (typeof same !== 'boolean') return { schedule: null, problems: [...problems, 'same_person_both_layers'] };
  return {
    schedule: {
      id: text(s['id']),
      timezone: text(s['timezone']),
      handoffDow: count(s['handoff_dow']),
      handoffTime: text(s['handoff_time']),
      anchorDate: text(s['anchor_date']),
      rules: { samePersonBothLayers: same ? 'allow' : 'forbid' },
      layers,
      overrides,
      vacations,
    },
    problems,
  };
}
