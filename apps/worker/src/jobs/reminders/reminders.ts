// The shift reminder (T-328, BUSINESS_LOGIC 5: "Напоминание за 24 ч до начала смены"). Every pass reads the schedules of each company in
// its scope, as core reads them (escalation/schedules.ts: overrides applied, a member who left skipped like one on vacation), and asks
// core `remindersDue` for every shift of every layer that starts within the next 24 h. Each shift is reminded once (scheduled_sends kind
// shift_reminder, key schedule:layer:person:start) with its outbox row in the same transaction:
//   - a shift is reminded at the first pass after 24 h before its start;
//   - a shift made later than that (an override, an accepted swap) is reminded at the next pass (core reminderForNewShift: at once);
//   - a shift that has begun is never reminded; a shift whose start moved is a new shift and is reminded again.
// The outbox cannot hold a message for a day (its wait is at most 60 min), so the reminder is written when it is due, never ahead.
// Bounds: REMINDER_MAX_SCHEDULES schedules per pass (a company with more goes on after the last one at its next pass, a cursor per
// company in the job), REMINDER_MAX_PER_PASS reminders WRITTEN per pass (the ones sent before are left out first, in one statement, so a
// large company progresses every pass and never walks the same first ones again).
import { type LayerKind, MAX_OVERRIDES, OnCallError, REMINDER_LEAD_MS, remindersDue, type Reminder, type Schedule } from '@dozor/core/oncall';
import { toCoreSchedule, VACATIONS_READ_LIMIT } from '../../escalation/schedules.ts';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { OnceLog, versionOf } from '../../notifier/digest/once-log.ts';
import { reminderKey, sendOnce } from '../../notifier/digest/once.ts';
import { REMINDER_MAX_PER_PASS, REMINDER_MAX_SCHEDULES } from '../../notifier/digest/params.ts';
import { shiftReminderPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';

type Row = Readonly<Record<string, unknown>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const LAYERS: readonly LayerKind[] = ['primary', 'secondary'];
const NIL = '00000000-0000-0000-0000-000000000000';

export interface DueReminder extends Reminder {
  readonly scheduleId: string;
  readonly layer: LayerKind;
}

/**
 * The reminders of a schedule for the shifts that start in (now, now + 24 h], every layer it has. Pure. `since = now - 24 h` makes core
 * look at exactly that span (its clamp), so a pass after a long downtime or the first pass after a deploy reminds every shift of the
 * next 24 h once, and none that has begun. A layer core cannot evaluate throws OnCallError.
 */
export function dueReminders(s: Schedule, nowMs: number): DueReminder[] {
  const kinds = LAYERS.filter((kind) => s.layers.some((l) => l.kind === kind));
  return kinds.flatMap((layer) =>
    remindersDue(s, nowMs - REMINDER_LEAD_MS, nowMs, REMINDER_LEAD_MS, layer)
      .reminders.filter((r) => r.shiftStart > nowMs && isId(r.userId))
      .map((r) => ({ ...r, scheduleId: s.id, layer })),
  );
}

interface LoadedSchedule {
  readonly schedule: Schedule;
  readonly version: number | null;
}

interface LoadedSchedules {
  readonly schedules: LoadedSchedule[];
  readonly unreadable: number;
  /** The id of the last schedule read when the page was full (more may follow), else null. */
  readonly next: string | null;
}

/** A page of the schedules of the company as core reads them for the next 24 h (members who left are on vacation over the whole span). */
async function loadSchedules(query: Query, orgId: string, nowMs: number, once: OnceLog, after: string): Promise<LoadedSchedules> {
  const heads = await query(
    `SELECT id::text AS id, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers,
            updated_at
       FROM schedules WHERE org_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [orgId, after, REMINDER_MAX_SCHEDULES],
  );
  const last = heads.at(-1)?.['id'];
  const next = heads.length === REMINDER_MAX_SCHEDULES && isId(last) ? last : null;
  if (heads.length === 0) return { schedules: [], unreadable: 0, next };
  const ids = heads.map((h) => h['id']).filter(isId);
  const layers = await query(
    `SELECT schedule_id::text AS schedule_id, kind, rotation_days, members::text[] AS members, offset_days, restrictions FROM schedule_layers
      WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) ORDER BY schedule_id, kind, id`,
    [orgId, ids],
  );
  // The calendar vacations (T-263) that touch (now, now + 24 h], once for the page: core skips a member away at the handover, so the
  // reminder goes to who really takes the shift. Bounded: the API keeps fewer than MAX_CALENDAR_VACATIONS within 731 days of any vacation.
  const vacations = await query(
    'SELECT user_id, starts_at, ends_at FROM oncall_vacations WHERE org_id = $1 AND ends_at > $2 AND starts_at <= $3 ORDER BY starts_at, id LIMIT $4',
    [orgId, new Date(nowMs), new Date(nowMs + REMINDER_LEAD_MS + 1), VACATIONS_READ_LIMIT],
  );
  // The overrides that touch (now, now + 24 h]: the newest MAX_OVERRIDES of each schedule (core's bound per schedule).
  const overrides = await query(
    `SELECT schedule_id, id, kind, user_id, starts_at, ends_at, created_by, created_at FROM (
       SELECT schedule_id::text AS schedule_id, id::text AS id, kind, user_id::text AS user_id, starts_at, ends_at, created_by::text AS created_by,
              created_at, row_number() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, id) AS n
         FROM schedule_overrides
        WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) AND ends_at > $3 AND starts_at <= $4) AS o
      WHERE n <= $5 ORDER BY schedule_id, created_at DESC, id`,
    [orgId, ids, new Date(nowMs), new Date(nowMs + REMINDER_LEAD_MS + 1), MAX_OVERRIDES],
  );
  const listed = [...new Set(layers.flatMap((r) => (Array.isArray(r['members']) ? r['members'].filter(isId) : [])))];
  const memberRows = listed.length === 0 ? [] : await query('SELECT user_id::text AS user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])', [orgId, listed]);
  const members = new Set(memberRows.map((r) => r['user_id']).filter(isId));
  const of = (rows: readonly Row[], id: string): Row[] => rows.filter((r) => r['schedule_id'] === id);
  // core covers a member who left with a vacation of [at - 1 day, at + 1 day]: centred on the middle of the span looked at.
  const at = nowMs + REMINDER_LEAD_MS / 2;
  const schedules: LoadedSchedule[] = [];
  let unreadable = 0;
  for (const head of heads) {
    const id = head['id'];
    if (!isId(id)) {
      unreadable += 1;
      continue;
    }
    const version = versionOf(head['updated_at']);
    const converted = toCoreSchedule({ schedule: head, vacations, layers: of(layers, id), overrides: of(overrides, id) }, members, at);
    // A permanent problem of the stored schedule: once per schedule, version and problem list, not on every pass. The list is part of the
    // key because a layer or an override can break without changing schedules.updated_at.
    if (converted.problems.length > 0) {
      const object = `${orgId}:${id}:${[...converted.problems].sort().join(',')}`;
      once.warn('reminders.schedule_problems', object, version, { orgId, scheduleId: id, problems: converted.problems });
    }
    if (converted.schedule === null) unreadable += 1;
    else schedules.push({ schedule: converted.schedule, version });
  }
  return { schedules, unreadable, next };
}

/** The keys among `keys` that were sent before (one statement). */
async function sentKeys(query: Query, orgId: string, keys: readonly string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await query("SELECT key FROM scheduled_sends WHERE org_id = $1 AND kind = 'shift_reminder' AND key = ANY ($2::text[])", [orgId, [...keys]]);
  return new Set(rows.map((r) => r['key']).filter((k): k is string => typeof k === 'string'));
}

export interface ReminderPass {
  /** schedules, unreadable, due, before (sent at an earlier pass), sent, deferred (due, not sent before, left for the next pass). */
  readonly counts: Counts;
  /** Where the next pass of this company starts (after this schedule id); null: at the beginning. */
  readonly next: string | null;
}

/** One pass over (a page of) the schedules of a company: the reminders that are due and were not written. */
export async function remindCompany(query: Query, orgId: string, nowMs: number, once: OnceLog, after: string = NIL): Promise<ReminderPass> {
  if (!Number.isSafeInteger(nowMs)) throw new RangeError('the clock gave no instant');
  const { schedules, unreadable, next } = await loadSchedules(query, orgId, nowMs, once, after);
  let broken = unreadable;
  const due: DueReminder[] = [];
  for (const { schedule, version } of schedules) {
    try {
      due.push(...dueReminders(schedule, nowMs));
    } catch (error) {
      if (!(error instanceof OnCallError)) throw error;
      broken += 1;
      once.warn('reminders.schedule_unusable', `${orgId}:${schedule.id}:${error.code}`, version, { orgId, scheduleId: schedule.id, code: error.code });
    }
  }
  const keyed = due.map((r) => ({ r, key: reminderKey(r.scheduleId, r.layer, r.userId, r.shiftStart) }));
  const before = await sentKeys(query, orgId, keyed.map((k) => k.key));
  const owed = keyed.filter((k) => !before.has(k.key));
  let sent = 0;
  // Only reminders not sent before count toward the cap: every pass gets further, the rest goes in the next one.
  for (const { r, key } of owed.slice(0, REMINDER_MAX_PER_PASS)) {
    const payload = shiftReminderPayload({ userId: r.userId, scheduleId: r.scheduleId, layer: r.layer, shiftStart: r.shiftStart, remindAt: r.remindAt });
    if ((await sendOnce(query, orgId, 'shift_reminder', key, payload)) !== null) sent += 1;
  }
  const deferred = Math.max(0, owed.length - REMINDER_MAX_PER_PASS);
  // A page with deferred reminders is read again at the next pass (from the same place), so they are reached before the cursor moves on.
  const counts = { schedules: schedules.length, unreadable: broken, due: due.length, before: before.size, sent, deferred, ...(next === null ? {} : { continued: 1 }) };
  return { counts, next: deferred > 0 ? (after === NIL ? null : after) : next };
}

export interface ShiftReminderJobOptions extends WalkOptions {
  /** The clock of the decisions; the database clock (SELECT now()) by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

/** The shift reminders of every company: start() after the database is up, stop() before it closes (see notifier/digest/README.md). */
export class ShiftReminderJob {
  readonly #walk: CompanyWalk;
  /** Companies with more schedules than one pass reads: where their next pass starts. Only such companies have an entry. */
  readonly #cursors = new Map<string, string>();

  constructor(options: ShiftReminderJobOptions) {
    const clock = options.clock ?? databaseNow;
    const once = new OnceLog(options.logger);
    this.#walk = new CompanyWalk('reminders', options, async (orgId, inScope) => {
      const pass = await inScope(async (query) => remindCompany(query, orgId, await clock(query), once, this.#cursors.get(orgId)));
      if (pass.next === null) this.#cursors.delete(orgId);
      else this.#cursors.set(orgId, pass.next);
      return pass.counts;
    });
  }

  start(): void {
    this.#walk.start();
  }

  stop(): Promise<void> {
    return this.#walk.stop();
  }

  tick(): Promise<WalkReport> {
    return this.#walk.tick();
  }
}
