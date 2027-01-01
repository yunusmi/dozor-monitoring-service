// Shift reminders (T-328): 24 h before a shift at the boundary, once per shift, overrides and both layers, members who left, a broken
// schedule logged once per version, the cap counting only what is written, the cursor over more schedules than a pass reads; one company
// against a fake database that keeps what was sent.
import type { Schedule } from '@dozor/core/oncall';
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { fakeQuery, memoryLogger } from '../../notifier/core/fakes.test-support.ts';
import { OnceLog } from '../../notifier/digest/once-log.ts';
import { SEND_ONCE_SQL } from '../../notifier/digest/once.ts';
import { REMINDER_MAX_PER_PASS, REMINDER_MAX_SCHEDULES } from '../../notifier/digest/params.ts';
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

const layer = (scheduleId: string): Row => ({ schedule_id: scheduleId, kind: 'primary', rotation_days: 7, members: [A, B], offset_days: 0, restrictions: null });
const idOf = (n: number): string => `01890000-0000-7000-8001-${n.toString(16).padStart(12, '0')}`;

/** Schedules paged by id like loadSchedules; `sent` holds the keys written (scheduled_sends), so a second pass sees them. */
function db(o: { heads?: Row[]; layers?: Row[]; vacations?: Row[]; overrides?: Row[]; members?: string[]; inserted?: boolean; sent?: Set<string> }) {
  const sent = o.sent ?? new Set<string>();
  const fake = fakeQuery(
    () => 0,
    (sql, values) => {
      if (sql.includes('FROM schedules')) {
        const after = String(values[1]);
        return (o.heads ?? [head()]).filter((h) => String(h['id']) > after).slice(0, Number(values[2]));
      }
      if (sql.includes('FROM schedule_layers')) return o.layers ?? [layer(S)];
      if (sql.includes('FROM oncall_vacations')) return o.vacations ?? [];
      if (sql.includes('FROM schedule_overrides')) return o.overrides ?? [];
      if (sql.includes('FROM memberships')) return (o.members ?? [A, B, C]).map((user_id) => ({ user_id }));
      if (sql.includes('FROM scheduled_sends')) {
        const keys = values[1];
        return Array.isArray(keys) ? keys.map(String).filter((key) => sent.has(key)).map((key) => ({ key })) : [];
      }
      if (sql.includes('FOR KEY SHARE')) return [{ id: ORG }];
      if (sql === SEND_ONCE_SQL) {
        if (o.inserted === false) return [];
        sent.add(String(values[2]));
        return [{ id: '1' }];
      }
      return undefined;
    },
  );
  return { ...fake, sent };
}

const once = (logger = memoryLogger()) => new OnceLog(logger);

describe('remindCompany', () => {
  it('writes one reminder per shift under its key, with the payload the delivery reads', async () => {
    const { query, statements } = db({});
    const now = B_START - 23 * HOUR;
    expect(await remindCompany(query, ORG, now, once())).toEqual({ counts: { schedules: 1, unreadable: 0, due: 1, before: 0, sent: 1, deferred: 0 }, next: null });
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

  it('a second pass writes nothing more; a second worker in between neither', async () => {
    const { query, statements } = db({});
    await remindCompany(query, ORG, B_START - 23 * HOUR, once());
    expect((await remindCompany(query, ORG, B_START - 22 * HOUR, once())).counts).toMatchObject({ due: 1, before: 1, sent: 0 });
    expect(statements.filter((s) => s.sql === SEND_ONCE_SQL)).toHaveLength(1);
    const raced = db({ inserted: false });
    expect((await remindCompany(raced.query, ORG, B_START - 23 * HOUR, once())).counts).toMatchObject({ due: 1, before: 0, sent: 0 });
  });

  it('an override read from the database is applied', async () => {
    const now = B_START - 24 * HOUR;
    const { query, statements } = db({
      overrides: [{ schedule_id: S, id: OVERRIDE, kind: 'swap', user_id: C, starts_at: new Date(now + HOUR), ends_at: new Date(now + 2 * HOUR), created_by: A, created_at: new Date(now - HOUR) }],
    });
    expect((await remindCompany(query, ORG, now, once())).counts).toMatchObject({ due: 3, sent: 3 });
    expect(statements.filter((s) => s.sql === SEND_ONCE_SQL).map((s) => String(s.values[2]).split(':')[2])).toEqual([C, A, B]);
  });

  it('a calendar absence at handoff sends the reminder to the available member', async () => {
    const { query, statements } = db({ vacations: [{ user_id: B, starts_at: new Date(B_START), ends_at: new Date(B_START + 2 * HOUR) }] });
    expect((await remindCompany(query, ORG, B_START - 24 * HOUR, once())).counts).toMatchObject({ due: 1, sent: 1 });
    expect(String(statements.find((s) => s.sql === SEND_ONCE_SQL)?.values[2])).toContain(`:${A}:`);
  });

  it('a member who left is not reminded (core skips them, the next member covers)', async () => {
    const { query, statements } = db({ members: [A] });
    expect((await remindCompany(query, ORG, B_START - 23 * HOUR, once())).counts).toMatchObject({ due: 1, sent: 1 });
    expect(String(statements.find((s) => s.sql === SEND_ONCE_SQL)?.values[2])).toContain(`:${A}:`);
  });

  it('a schedule that cannot be read is reported once per version and skipped; no schedule at all reads nothing more', async () => {
    const logger = memoryLogger();
    const log = once(logger);
    const broken = db({ heads: [head({ same_person_both_layers: 'yes', updated_at: new Date(1) })] });
    expect((await remindCompany(broken.query, ORG, B_START - 23 * HOUR, log)).counts).toEqual({ schedules: 0, unreadable: 1, due: 0, before: 0, sent: 0, deferred: 0 });
    expect(logger.events()).toEqual(['reminders.schedule_problems']);
    expect(logger.lines[0]?.fields).toEqual({ orgId: ORG, scheduleId: S, problems: ['same_person_both_layers'] });
    // the next passes are silent about it; a change that keeps it broken is reported again
    await remindCompany(broken.query, ORG, B_START - 22 * HOUR, log);
    expect(logger.lines).toHaveLength(1);
    const changed = db({ heads: [head({ same_person_both_layers: 'yes', updated_at: new Date(2) })] });
    await remindCompany(changed.query, ORG, B_START - 22 * HOUR, log);
    expect(logger.lines).toHaveLength(2);
    // a layer that breaks leaves schedules.updated_at as it is: the new problem list is logged all the same, once
    const layerBroken = db({ heads: [head({ same_person_both_layers: 'yes', updated_at: new Date(2) })], layers: [{ ...layer(S), restrictions: 'x' }] });
    await remindCompany(layerBroken.query, ORG, B_START - 22 * HOUR, log);
    await remindCompany(layerBroken.query, ORG, B_START - 21 * HOUR, log);
    expect(logger.lines).toHaveLength(3);
    expect(logger.lines[2]?.fields['problems']).toEqual(['layers[0].restrictions', 'same_person_both_layers']);
    const none = db({ heads: [] });
    expect((await remindCompany(none.query, ORG, B_START, once())).counts).toEqual({ schedules: 0, unreadable: 0, due: 0, before: 0, sent: 0, deferred: 0 });
    expect(none.statements).toHaveLength(1);
  });

  it('only reminders written count toward the cap: the ones sent before are left out first, the rest goes in the next pass', async () => {
    // 200 schedules, each with three shifts in the next 24 h (an override cuts the shift of A): 600 due, more than the cap of 500
    const now = B_START - 24 * HOUR;
    const ids = Array.from({ length: REMINDER_MAX_SCHEDULES }, (_, n) => idOf(n + 1));
    const store = db({
      heads: ids.map((id) => head({ id })),
      layers: ids.map(layer),
      overrides: ids.map((id, n) => ({ schedule_id: id, id: idOf(1000 + n), kind: 'swap', user_id: C, starts_at: new Date(now + HOUR), ends_at: new Date(now + 2 * HOUR), created_by: A, created_at: new Date(now - HOUR) })),
    });
    const first = await remindCompany(store.query, ORG, now, once());
    expect(first.counts).toEqual({ schedules: REMINDER_MAX_SCHEDULES, unreadable: 0, due: 600, before: 0, sent: REMINDER_MAX_PER_PASS, deferred: 100, continued: 1 });
    // the page is read again (the cursor does not move past deferred reminders)
    expect(first.next).toBeNull();
    const second = await remindCompany(store.query, ORG, now + 60_000, once());
    expect(second.counts).toMatchObject({ due: 600, before: REMINDER_MAX_PER_PASS, sent: 100, deferred: 0 });
    expect(second.next).toBe(idOf(REMINDER_MAX_SCHEDULES));
    expect(store.sent.size).toBe(600);
    // the one statement that leaves out the ones sent before
    expect(store.statements.filter((s) => s.sql.includes('FROM scheduled_sends'))).toHaveLength(2);
  });

  it('more schedules than a pass reads: the next pass goes on after the last one read', async () => {
    const ids = Array.from({ length: REMINDER_MAX_SCHEDULES + 30 }, (_, n) => idOf(n + 1));
    const store = db({ heads: ids.map((id) => head({ id })), layers: ids.map(layer) });
    const now = B_START - 23 * HOUR;
    const first = await remindCompany(store.query, ORG, now, once());
    expect(first).toEqual({ counts: { schedules: REMINDER_MAX_SCHEDULES, unreadable: 0, due: REMINDER_MAX_SCHEDULES, before: 0, sent: REMINDER_MAX_SCHEDULES, deferred: 0, continued: 1 }, next: idOf(REMINDER_MAX_SCHEDULES) });
    const second = await remindCompany(store.query, ORG, now, once(), first.next ?? undefined);
    expect(second).toEqual({ counts: { schedules: 30, unreadable: 0, due: 30, before: 0, sent: 30, deferred: 0 }, next: null });
    expect(store.sent.size).toBe(REMINDER_MAX_SCHEDULES + 30);
  });

  it('a malformed zone never reminds at a guessed time', async () => {
    const { query, statements } = db({ heads: [head({ timezone: 'Nowhere/Land' })] });
    const { counts } = await remindCompany(query, ORG, B_START - 23 * HOUR, once());
    expect(counts['sent']).toBe(0);
    expect(statements.some((s) => s.sql === SEND_ONCE_SQL)).toBe(false);
  });

  it('refuses a clock that is not an instant', async () => {
    const { query } = db({});
    await expect(remindCompany(query, ORG, Number.NaN, once())).rejects.toThrow(RangeError);
  });
});
