// Shift reminders (T-328): 24 h before a shift at the boundary, once per shift, overrides and both layers, members who left, a broken
// schedule; one company against a fake database.
import type { Schedule } from '@dozor/core/oncall';
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { fakeQuery, memoryLogger } from '../../notifier/core/fakes.test-support.ts';
import { SEND_ONCE_SQL } from '../../notifier/digest/once.ts';
import { readScheduledMessage } from '../../notifier/digest/payload.ts';
import { dueReminders, remindCompany } from './reminders.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const S = '01890000-0000-7000-8000-000000000002';
const A = '01890000-0000-7000-8000-00000000000a';
const B = '01890000-0000-7000-8000-00000000000b';
const C = '01890000-0000-7000-8000-00000000000c';
const OVERRIDE = '01890000-0000-7000-8000-000000000003';
const HOUR = 3_600_000;
const at = (iso: string): number => Date.parse(iso);
// Weekly handoff Wednesday 09:00 Moscow (06:00 UTC); A from 2026-12-02, B from 2026-12-09, A again from 2026-12-16.
const B_START = at('2026-12-09T06:00:00Z');

const schedule = (over: Partial<Schedule> = {}): Schedule => ({
  id: S,
  timezone: 'Europe/Moscow',
  handoffDow: 3,
  handoffTime: '09:00',
  anchorDate: '2026-12-02',
  rules: { samePersonBothLayers: 'allow' },
  layers: [{ kind: 'primary', rotationDays: 7, members: [A, B], offsetDays: 0 }],
  overrides: [],
  vacations: [],
  ...over,
});

describe('dueReminders', () => {
  it('a shift is due from exactly 24 h before its start until it starts', () => {
    expect(dueReminders(schedule(), B_START - 24 * HOUR - 1)).toEqual([]);
    const exact = dueReminders(schedule(), B_START - 24 * HOUR);
    expect(exact).toEqual([{ scheduleId: S, layer: 'primary', userId: B, shiftStart: B_START, remindAt: B_START - 24 * HOUR }]);
    // a pass that comes late (a downtime) still reminds, once the shift has not begun
    expect(dueReminders(schedule(), B_START - 1)).toEqual(exact);
    expect(dueReminders(schedule(), B_START)).toEqual([]);
  });

  it('an override inside the next 24 h is a shift of its own, reminded at once; the cover is the override person', () => {
    const now = B_START - 24 * HOUR;
    const override = { id: OVERRIDE, kind: 'manual' as const, createdAt: now, userId: C, startsAt: now + 6 * HOUR, endsAt: now + 12 * HOUR };
    const due = dueReminders(schedule({ overrides: [override] }), now);
    expect(due.map((r) => [r.userId, (r.shiftStart - now) / HOUR])).toEqual([
      [C, 6],
      // A goes on after the cover: a run of its own
      [A, 12],
      [B, 24],
    ]);
    expect(due[0]?.remindAt).toBe(now + 6 * HOUR - 24 * HOUR);
  });

  it('the secondary layer is reminded as such', () => {
    const s = schedule({ layers: [{ kind: 'primary', rotationDays: 7, members: [A, B], offsetDays: 0 }, { kind: 'secondary', rotationDays: 7, members: [C, A], offsetDays: 0 }] });
    const due = dueReminders(s, B_START - 24 * HOUR);
    expect(due.map((r) => [r.layer, r.userId])).toEqual([
      ['primary', B],
      ['secondary', A],
    ]);
  });

  it('a person on vacation over the shift is not reminded; the one who covers is', () => {
    const s = schedule({ vacations: [{ userId: B, startsAt: B_START - 48 * HOUR, endsAt: B_START + 48 * HOUR }] });
    expect(dueReminders(s, B_START - 24 * HOUR).map((r) => r.userId)).toEqual([A]);
  });
});

const head = (over: Record<string, unknown> = {}): Row => ({
  id: S,
  timezone: 'Europe/Moscow',
  handoff_dow: 3,
  handoff_time: '09:00:00',
  anchor_date: '2026-12-02',
  same_person_both_layers: false,
  ...over,
});

function db(o: { heads?: Row[]; layers?: Row[]; overrides?: Row[]; members?: string[]; inserted?: boolean }) {
  return fakeQuery(
    () => 0,
    (sql) => {
      if (sql.includes('FROM schedules')) return o.heads ?? [head()];
      if (sql.includes('FROM schedule_layers')) return o.layers ?? [{ schedule_id: S, kind: 'primary', rotation_days: 7, members: [A, B], offset_days: 0, restrictions: null }];
      if (sql.includes('FROM schedule_overrides')) return o.overrides ?? [];
      if (sql.includes('FROM memberships')) return (o.members ?? [A, B, C]).map((user_id) => ({ user_id }));
      if (sql.includes('FOR KEY SHARE')) return [{ id: ORG }];
      if (sql === SEND_ONCE_SQL) return o.inserted === false ? [] : [{ id: '1' }];
      return undefined;
    },
  );
}

describe('remindCompany', () => {
  it('writes one reminder per shift under its key, with the payload the delivery reads', async () => {
    const { query, statements } = db({});
    const now = B_START - 23 * HOUR;
    expect(await remindCompany(query, ORG, now, memoryLogger())).toEqual({ schedules: 1, unreadable: 0, due: 1, sent: 1 });
    const send = statements.find((s) => s.sql === SEND_ONCE_SQL);
    expect(send?.values.slice(0, 3)).toEqual([ORG, 'shift_reminder', `${S}:primary:${B}:${String(B_START)}`]);
    expect(readScheduledMessage('notify', JSON.parse(String(send?.values[3])))).toEqual({
      kind: 'shift_reminder',
      payload: { v: 1, source: 'shift_reminder', userId: B, scheduleId: S, layer: 'primary', shiftStart: B_START, remindAt: B_START - 24 * HOUR },
    });
    // the overrides are read for (now, now + 24 h]
    const overrides = statements.find((s) => s.sql.includes('FROM schedule_overrides'));
    expect(overrides?.values.slice(2, 4)).toEqual([new Date(now), new Date(now + 24 * HOUR + 1)]);
  });

  it('a second pass (or a second worker) writes nothing more', async () => {
    const { query } = db({ inserted: false });
    expect(await remindCompany(query, ORG, B_START - 23 * HOUR, memoryLogger())).toEqual({ schedules: 1, unreadable: 0, due: 1, sent: 0 });
  });

  it('an override read from the database is applied', async () => {
    const now = B_START - 24 * HOUR;
    const { query, statements } = db({
      overrides: [{ schedule_id: S, id: OVERRIDE, kind: 'swap', user_id: C, starts_at: new Date(now + HOUR), ends_at: new Date(now + 2 * HOUR), created_by: A, created_at: new Date(now - HOUR) }],
    });
    expect(await remindCompany(query, ORG, now, memoryLogger())).toMatchObject({ due: 3, sent: 3 });
    expect(statements.filter((s) => s.sql === SEND_ONCE_SQL).map((s) => String(s.values[2]).split(':')[2])).toEqual([C, A, B]);
  });

  it('a member who left is not reminded (core skips them, the next member covers)', async () => {
    const { query, statements } = db({ members: [A] });
    expect(await remindCompany(query, ORG, B_START - 23 * HOUR, memoryLogger())).toMatchObject({ due: 1, sent: 1 });
    expect(String(statements.find((s) => s.sql === SEND_ONCE_SQL)?.values[2])).toContain(`:${A}:`);
  });

  it('a schedule that cannot be read is reported and skipped; no schedule at all reads nothing more', async () => {
    const logger = memoryLogger();
    const broken = db({ heads: [head({ same_person_both_layers: 'yes' })] });
    expect(await remindCompany(broken.query, ORG, B_START - 23 * HOUR, logger)).toEqual({ schedules: 0, unreadable: 1, due: 0, sent: 0 });
    expect(logger.events()).toEqual(['reminders.schedule_problems']);
    expect(logger.lines[0]?.fields).toEqual({ orgId: ORG, scheduleId: S, problems: ['same_person_both_layers'] });
    const none = db({ heads: [] });
    expect(await remindCompany(none.query, ORG, B_START, memoryLogger())).toEqual({ schedules: 0, unreadable: 0, due: 0, sent: 0 });
    expect(none.statements).toHaveLength(1);
  });

  it('a malformed zone never reminds at a guessed time', async () => {
    const { query, statements } = db({ heads: [head({ timezone: 'Nowhere/Land' })] });
    const counts = await remindCompany(query, ORG, B_START - 23 * HOUR, memoryLogger());
    expect(counts['sent']).toBe(0);
    expect(statements.some((s) => s.sql === SEND_ONCE_SQL)).toBe(false);
  });

  it('refuses a clock that is not an instant', async () => {
    const { query } = db({});
    await expect(remindCompany(query, ORG, Number.NaN, memoryLogger())).rejects.toThrow(RangeError);
  });
});
