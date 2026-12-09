// The shift reminder (T-328, BUSINESS_LOGIC 5: "Напоминание за 24 ч до начала смены"). Every pass reads the schedules of each company in
// its scope, as core reads them (escalation/schedules.ts: overrides applied, a member who left skipped like one on vacation), and asks
// core `remindersDue` for every shift of every layer that starts within the next 24 h. Each shift is reminded once (scheduled_sends kind
// shift_reminder, key schedule:layer:person:start) with its outbox row in the same transaction:
//   - a shift is reminded at the first pass after 24 h before its start;
//   - a shift made later than that (an override, an accepted swap) is reminded at the next pass (core reminderForNewShift: at once);
//   - a shift that has begun is never reminded; a shift whose start moved is a new shift and is reminded again.
// The outbox cannot hold a message for a day (its wait is at most 60 min), so the reminder is written when it is due, never ahead.
import { type LayerKind, MAX_OVERRIDES, OnCallError, REMINDER_LEAD_MS, remindersDue, type Reminder, type Schedule } from '@dozor/core/oncall';
import { toCoreSchedule } from '../../escalation/schedules.ts';
import type { Logger } from '../../logger.ts';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { reminderKey, sendOnce } from '../../notifier/digest/once.ts';
import { REMINDER_MAX_PER_PASS, REMINDER_MAX_SCHEDULES } from '../../notifier/digest/params.ts';
import { shiftReminderPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';

type Row = Readonly<Record<string, unknown>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const LAYERS: readonly LayerKind[] = ['primary', 'secondary'];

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

interface LoadedSchedules {
  readonly schedules: Schedule[];
  readonly unreadable: number;
}

/** The schedules of the company as core reads them for the next 24 h (members who left are on vacation over the whole span). */
async function loadSchedules(query: Query, orgId: string, nowMs: number, logger: Logger): Promise<LoadedSchedules> {
  const heads = await query(
    `SELECT id::text AS id, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers
       FROM schedules WHERE org_id = $1 ORDER BY id LIMIT $2`,
    [orgId, REMINDER_MAX_SCHEDULES],
  );
  if (heads.length === 0) return { schedules: [], unreadable: 0 };
  const ids = heads.map((h) => h['id']).filter(isId);
  const layers = await query(
    `SELECT schedule_id::text AS schedule_id, kind, rotation_days, members::text[] AS members, offset_days, restrictions FROM schedule_layers
      WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) ORDER BY schedule_id, kind, id`,
    [orgId, ids],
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
  const schedules: Schedule[] = [];
  let unreadable = 0;
  for (const head of heads) {
    const id = head['id'];
    if (!isId(id)) {
      unreadable += 1;
      continue;
    }
    const converted = toCoreSchedule({ schedule: head, layers: of(layers, id), overrides: of(overrides, id) }, members, at);
    if (converted.problems.length > 0) logger.warn('reminders.schedule_problems', { orgId, scheduleId: id, problems: converted.problems });
    if (converted.schedule === null) unreadable += 1;
    else schedules.push(converted.schedule);
  }
  return { schedules, unreadable };
}

/** One company: the reminders that are due and were not written. Counts: schedules, unreadable, due, sent. */
export async function remindCompany(query: Query, orgId: string, nowMs: number, logger: Logger): Promise<Counts> {
  if (!Number.isSafeInteger(nowMs)) throw new RangeError('the clock gave no instant');
  const { schedules, unreadable } = await loadSchedules(query, orgId, nowMs, logger);
  let broken = unreadable;
  let due = 0;
  let sent = 0;
  for (const s of schedules) {
    let reminders: DueReminder[];
    try {
      reminders = dueReminders(s, nowMs);
    } catch (error) {
      if (!(error instanceof OnCallError)) throw error;
      broken += 1;
      logger.warn('reminders.schedule_unusable', { orgId, scheduleId: s.id, code: error.code });
      continue;
    }
    for (const r of reminders) {
      // The rest of a very large company goes in the next pass: every reminder is once only.
      if (due >= REMINDER_MAX_PER_PASS) return { schedules: schedules.length, unreadable: broken, due, sent, deferred: 1 };
      due += 1;
      const payload = shiftReminderPayload({ userId: r.userId, scheduleId: r.scheduleId, layer: r.layer, shiftStart: r.shiftStart, remindAt: r.remindAt });
      if ((await sendOnce(query, orgId, 'shift_reminder', reminderKey(r.scheduleId, r.layer, r.userId, r.shiftStart), payload)) !== null) sent += 1;
    }
  }
  return { schedules: schedules.length, unreadable: broken, due, sent };
}

export interface ShiftReminderJobOptions extends WalkOptions {
  /** The clock of the decisions; the database clock (SELECT now()) by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

/** The shift reminders of every company: start() after the database is up, stop() before it closes (see notifier/digest/README.md). */
export class ShiftReminderJob {
  readonly #walk: CompanyWalk;

  constructor(options: ShiftReminderJobOptions) {
    const clock = options.clock ?? databaseNow;
    this.#walk = new CompanyWalk('reminders', options, async (query, orgId) => remindCompany(query, orgId, await clock(query), options.logger));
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
