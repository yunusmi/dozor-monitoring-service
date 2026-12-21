// T-369 (owner 2026-12-20): swap requests and shift reminders that fall into quiet hours are delivered when quiet hours end, not dropped.
// A stand in memory plays the outbox: the planner writes its rows into it, and `drain` takes every pending hold when it is due, as the
// relay would (the relay never takes a row before its due time, core decideSend). The database clock is the stand's `nowMs`.
import { describe, expect, it } from 'vitest';
import type { Recipient } from '@dozor/core/oncall';
import { type NotifierPolicy, type Person, planIncident } from '../core/audience.ts';
import type { DeliveryOutcome, TakenRow } from '../core/consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { MAX_WAIT_MS } from '../core/params.ts';
import { type Message, type OncallSwap, oncallSwapPayload, readMessage } from '../core/payload.ts';
import { shiftReminderPayload, type ShiftReminder, sloBurnPayload } from '../digest/payload.ts';
import { INTERIM_PERSON_NOTICE_POLICY } from './params.ts';
import { noticeKey } from './plan.ts';
import { noticeHoldPayload, PersonNoticePlanner } from './planner.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const FROM = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const TO = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const REQUEST = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const SLO = '0190a1b2-c3d4-7e5f-8a9b-000000000005';
const CONTACT_TO = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const MIN = 60_000;
const HOUR = 60 * MIN;
const PARENT = '40';

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

interface World {
  /** The zone of TO (users.timezone). */
  timeZone: string;
  /** Quiet hours of TO's rules (both severities); null: none. */
  quiet: { from: string; to: string } | null;
  /** The steps of TO's warning rule. */
  steps: { channel: 'email'; delay_s: number }[];
  /** swap_requests.status of REQUEST; null: no such row. */
  swapStatus: string | null;
  /** The members of the primary layer of SCHEDULE (weekly, Monday 09:00 UTC, from 2026-12-07: the first one that week). */
  layer: string[];
  members: string[];
  /** The schedule row is one core cannot read. */
  broken: boolean;
}

interface StandRow {
  readonly id: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly createdAtMs: number;
  readonly dueAtMs: number | null;
}

const source = (row: StandRow): unknown => row.payload['source'];

class Stand {
  readonly rows: StandRow[] = [];
  readonly handled = new Set<string>();
  readonly outcomes: Array<{ readonly id: string; readonly outcome: DeliveryOutcome }> = [];
  readonly logger = memoryLogger();
  readonly world: World;
  nowMs: number;
  #nextId = 100;
  /** Two workers: two planners over the same database. */
  readonly #planners: PersonNoticePlanner[];

  constructor(nowMs: number, world: Partial<World> = {}) {
    this.nowMs = nowMs;
    this.world = { timeZone: 'Europe/Moscow', quiet: { from: '22:00', to: '07:00' }, steps: [{ channel: 'email', delay_s: 0 }], swapStatus: 'pending', layer: [FROM, TO], members: [FROM, TO], broken: false, ...world };
    const { query } = fakeQuery(() => this.nowMs, (sql, values) => this.#answer(sql, values));
    this.#planners = [0, 1].map(() => new PersonNoticePlanner({ app: fakeTenant(query), logger: this.logger, policy, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email', 'push']) }));
  }

  /** A row written by a producer (the API, the reminder job) now. */
  produce(payload: OncallSwap | ShiftReminder | Record<string, unknown>): StandRow {
    const row = { id: PARENT, kind: 'notify', payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>, createdAtMs: this.nowMs, dueAtMs: null };
    this.rows.push(row);
    return row;
  }

  #answer(sql: string, values: readonly unknown[]): Record<string, unknown>[] | undefined {
    const w = this.world;
    const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
    if (sql.startsWith('INSERT INTO outbox')) {
      const due = values[3];
      this.rows.push({
        id: String(this.#nextId++),
        kind: String(values[1]),
        payload: JSON.parse(String(values[2])) as Record<string, unknown>,
        createdAtMs: this.nowMs,
        dueAtMs: due instanceof Date ? due.getTime() : null,
      });
      return [];
    }
    if (sql.includes("payload->>'key'")) {
      return this.rows
        .filter((r) => Number(r.id) > Number(values[1]) && r.payload['parent'] === values[2] && ['delivery', 'notice', 'notice_hold'].includes(String(source(r))))
        .map((r) => ({ key: r.payload['key'] }));
    }
    if (sql.includes('FROM swap_requests')) return w.swapStatus === null ? [] : [{ status: w.swapStatus }];
    if (sql.includes('FROM memberships WHERE') && sql.includes('user_id = ANY')) return w.members.filter((id) => asked(values[1]).includes(id)).map((user_id) => ({ user_id }));
    if (sql.includes('FROM memberships WHERE')) return [{ user_id: TO }];
    if (sql.includes('FROM users u')) return w.members.filter((id) => asked(values[1]).includes(id)).map((id) => ({ id, timezone: w.timeZone }));
    if (sql.includes('FROM user_rules')) {
      if (!asked(values[1]).includes(TO)) return [];
      const quiet_hours = w.quiet;
      return [
        { user_id: TO, severity: 'warning', steps: w.steps, quiet_hours, only_on_shift: false },
        { user_id: TO, severity: 'critical', steps: [{ channel: 'email', delay_s: 0 }], quiet_hours, only_on_shift: false },
      ];
    }
    if (sql.includes('FROM user_contacts')) return [{ user_id: TO, id: CONTACT_TO, type: 'email', value: 'to@example.test', verified_at: new Date(Date.UTC(2026, 0, 1)) }];
    if (sql.includes('FROM schedules')) return [{ id: SCHEDULE, timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00:00', anchor_date: '2026-12-07', same_person_both_layers: w.broken ? null : true }];
    if (sql.includes('FROM schedule_layers')) return [{ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: w.layer, offset_days: 0, restrictions: null }];
    return undefined;
  }

  /** The consumer's take of a row at `nowMs` by worker `worker`, then the planner. */
  async handle(row: StandRow, worker = 0): Promise<DeliveryOutcome> {
    const message = readMessage(row.kind, row.payload);
    if (message === null) throw new Error(`row ${row.id} is not readable`);
    const taken: TakenRow = { orgId: ORG, id: row.id, kind: row.kind, message, attempts: 0, maxAttempts: 5, createdAtMs: row.createdAtMs, dueAtMs: row.dueAtMs, nowMs: this.nowMs };
    const outcome = await this.#planners[worker]!.handle(taken);
    this.handled.add(row.id);
    this.outcomes.push({ id: row.id, outcome });
    return outcome;
  }

  holds(): StandRow[] {
    return this.rows.filter((r) => source(r) === 'notice_hold');
  }

  notices(): StandRow[] {
    return this.rows.filter((r) => source(r) === 'notice');
  }

  /** The next hold that is not handled yet, by due time. */
  pending(): StandRow | undefined {
    return this.holds()
      .filter((r) => !this.handled.has(r.id))
      .sort((a, b) => (a.dueAtMs ?? a.createdAtMs) - (b.dueAtMs ?? b.createdAtMs))[0];
  }

  /**
   * Every pending hold, each when it is due (the relay sends at the due time, not before), until none is left. `redeliver`: every hop is
   * handled a second time by the other worker (a lost result, a second copy). `between` runs before each hop (the world may change).
   */
  async drain(options: { readonly redeliver?: boolean; readonly between?: (row: StandRow, stand: Stand) => void } = {}): Promise<void> {
    for (let hops = 0; hops < 200; hops++) {
      const row = this.pending();
      if (row === undefined) return;
      this.nowMs = Math.max(this.nowMs, row.dueAtMs ?? row.createdAtMs);
      options.between?.(row, this);
      await this.handle(row);
      if (options.redeliver === true) await this.handle(row, 1);
    }
    throw new Error('the hold never ends');
  }
}

const swap = (over: Partial<Omit<OncallSwap, 'v' | 'source'>> = {}): OncallSwap =>
  oncallSwapPayload({
    event: 'oncall.swap.requested',
    userId: TO,
    requestId: REQUEST,
    scheduleId: SCHEDULE,
    fromUserId: FROM,
    toUserId: TO,
    startsAt: Date.UTC(2026, 11, 12, 9),
    endsAt: Date.UTC(2026, 11, 13, 9),
    ...over,
  });

const MAIL_KEY = noticeKey(PARENT, `user:${TO}:${CONTACT_TO}`, 0);

/** A swap request written at `at`, planned two seconds later, then every hop when it is due. */
async function requestAt(at: number, world: Partial<World> = {}, payload: OncallSwap = swap(), options: Parameters<Stand['drain']>[0] = {}) {
  const stand = new Stand(at, world);
  const parent = stand.produce(payload);
  stand.nowMs = at + 2_000;
  const first = await stand.handle(parent);
  if (options.redeliver === true) await stand.handle(parent, 1);
  await stand.drain(options);
  return { stand, first };
}

describe('T-369: a swap request inside quiet hours arrives when they end', () => {
  // 2026-12-09 23:00 in Moscow (UTC+3, no DST): quiet hours 22:00-07:00 end at 2026-12-10 04:00 UTC
  const NIGHT = Date.UTC(2026, 11, 9, 20);
  const END = Date.UTC(2026, 11, 10, 4);

  it('the parent writes no notice but a hold; the hold hops at most an hour at a time and the notice is written exactly at the end', async () => {
    const { stand, first } = await requestAt(NIGHT);
    expect(first).toEqual({ kind: 'sent' });
    expect(stand.logger.lines.find((l) => l.event === 'notifier.notices')?.fields).toEqual({ orgId: ORG, outboxId: PARENT, kind: 'oncall_swap', deliveries: 0, held: true, written: 1 });
    const notices = stand.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ createdAtMs: END, dueAtMs: null });
    expect(notices[0]?.payload).toMatchObject({ source: 'notice', parent: PARENT, key: MAIL_KEY, about: swap(), target: { type: 'contact', userId: TO, contactId: CONTACT_TO } });
    // hops 1..7 an hour apart from the planning, the 8th exactly at the end of quiet hours
    const holds = stand.holds();
    expect(holds.map((h) => h.payload['hop'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(holds.at(-1)?.dueAtMs).toBe(END);
    for (const h of holds) {
      // Q-52 stays: no row waits longer than MAX_WAIT_MS; every hop is a child of the first row and counts from its instant
      expect((h.dueAtMs ?? 0) - h.createdAtMs).toBeLessThanOrEqual(MAX_WAIT_MS);
      expect(h.payload).toMatchObject({ parent: PARENT, at: NIGHT, about: swap() });
    }
    expect(stand.outcomes.every((o) => o.outcome.kind === 'sent')).toBe(true);
    expect(stand.pending()).toBeUndefined();
  });

  it('exactly at the end is due; a hop a millisecond before it writes no notice and holds until the end', async () => {
    const stand = new Stand(NIGHT);
    stand.produce(swap());
    const hop = { id: '90', kind: 'notify', payload: noticeHoldPayload(PARENT, 5, NIGHT, swap()) as unknown as Record<string, unknown>, createdAtMs: END - HOUR, dueAtMs: END - 1 };
    stand.rows.push(hop);
    stand.nowMs = END - 1;
    expect(await stand.handle(hop)).toEqual({ kind: 'sent' });
    expect(stand.notices()).toEqual([]);
    const next = stand.pending();
    expect(next).toMatchObject({ dueAtMs: END, createdAtMs: END - 1, payload: { hop: 6 } });
    stand.nowMs = END;
    await stand.handle(next!);
    expect(stand.notices().map((n) => [n.createdAtMs, n.dueAtMs])).toEqual([[END, null]]);
    expect(stand.pending()).toBeUndefined();
  });

  it('outside quiet hours nothing is held: the notice is written at once (as before)', async () => {
    const { stand } = await requestAt(Date.UTC(2026, 11, 10, 9));
    expect(stand.holds()).toEqual([]);
    expect(stand.notices().map((n) => n.dueAtMs)).toEqual([null]);
  });

  it('quiet hours ending within the hour are held too: the notice is checked and written at their end', async () => {
    const { stand } = await requestAt(END - 20 * MIN);
    expect(stand.holds().map((h) => h.dueAtMs)).toEqual([END]);
    expect(stand.notices().map((n) => n.createdAtMs)).toEqual([END]);
  });

  it('a later step of the rule keeps its distance after the end (spread) and is written at its own time', async () => {
    const { stand } = await requestAt(NIGHT, { steps: [{ channel: 'email', delay_s: 0 }, { channel: 'email', delay_s: 600 }] });
    expect(stand.notices().map((n) => [n.payload['key'], n.createdAtMs])).toEqual([
      [MAIL_KEY, END],
      [noticeKey(PARENT, `user:${TO}:${CONTACT_TO}`, 1), END + 10 * MIN],
    ]);
  });
});

describe('T-369: time zones and DST', () => {
  // quiet hours 22:00-07:00 of the person, a request at 23:30 (or 23:00) of their evening
  const cases = [
    // spring forward 2026-03-08 02:00 EST -> 03:00 EDT: 07:00 EDT is 11:00 UTC, not 12:00
    { zone: 'America/New_York', at: Date.UTC(2026, 2, 8, 4, 30), end: Date.UTC(2026, 2, 8, 11) },
    // fall back 2026-11-01 02:00 EDT -> 01:00 EST: 07:00 EST is 12:00 UTC
    { zone: 'America/New_York', at: Date.UTC(2026, 10, 1, 3, 30), end: Date.UTC(2026, 10, 1, 12) },
    // Europe: 2026-03-29 02:00 CET -> 03:00 CEST: 07:00 CEST is 05:00 UTC
    { zone: 'Europe/Berlin', at: Date.UTC(2026, 2, 28, 22), end: Date.UTC(2026, 2, 29, 5) },
    // 2026-10-25 03:00 CEST -> 02:00 CET: 07:00 CET is 06:00 UTC
    { zone: 'Europe/Berlin', at: Date.UTC(2026, 9, 24, 21), end: Date.UTC(2026, 9, 25, 6) },
    // no DST, east of UTC: 23:00 JST is 14:00 UTC, 07:00 JST is 22:00 UTC of the same UTC day
    { zone: 'Asia/Tokyo', at: Date.UTC(2026, 11, 9, 14), end: Date.UTC(2026, 11, 9, 22) },
  ];

  for (const c of cases) {
    it(`${c.zone} from ${new Date(c.at).toISOString()}: delivered at 07:00 local = ${new Date(c.end).toISOString()}`, async () => {
      const payload = swap({ startsAt: c.end + 24 * HOUR, endsAt: c.end + 48 * HOUR });
      const { stand } = await requestAt(c.at, { timeZone: c.zone }, payload);
      expect(stand.notices().map((n) => n.createdAtMs)).toEqual([c.end]);
      for (const h of stand.holds()) expect((h.dueAtMs ?? 0) - h.createdAtMs).toBeLessThanOrEqual(MAX_WAIT_MS);
    });
  }
});

describe('T-369: a held notice that stops mattering is not sent', () => {
  const NIGHT = Date.UTC(2026, 11, 9, 20);
  const END = Date.UTC(2026, 11, 10, 4);

  for (const [status, reason] of [['accepted', 'swap_decided'], ['declined', 'swap_decided'], ['cancelled', 'swap_decided'], ['expired', 'swap_decided'], [null, 'swap_gone']] as const) {
    it(`the request was ${status ?? 'deleted'} during quiet hours: the next hop is cancelled (${reason}), nothing is sent, the chain ends`, async () => {
      const { stand } = await requestAt(NIGHT, {}, swap(), {
        between: (row, s) => {
          if (row.payload['hop'] === 3) s.world.swapStatus = status;
        },
      });
      expect(stand.notices()).toEqual([]);
      expect(stand.outcomes.at(-1)?.outcome).toEqual({ kind: 'cancelled', reason });
      expect(stand.holds().map((h) => h.payload['hop'])).toEqual([1, 2, 3]);
      expect(stand.logger.lines.at(-1)).toMatchObject({ event: 'notifier.held_notice_cancelled', fields: { reason, hop: 3 } });
    });
  }

  it('control: the request still pending at the end is sent', async () => {
    const { stand } = await requestAt(NIGHT);
    expect(stand.notices()).toHaveLength(1);
  });

  it('an accepted notice is news that stays true: its swap row is not read', async () => {
    const { stand } = await requestAt(NIGHT, { swapStatus: 'accepted' }, swap({ event: 'oncall.swap.accepted' }));
    expect(stand.notices()).toHaveLength(1);
  });

  it('a shift that started more than 60 min before the end: no notice; exactly 60 min before: sent', async () => {
    const late = await requestAt(NIGHT, { swapStatus: 'accepted' }, swap({ event: 'oncall.swap.accepted', startsAt: END - HOUR - 1, endsAt: END + 12 * HOUR }));
    expect(late.stand.notices()).toEqual([]);
    expect(late.stand.outcomes.at(-1)?.outcome).toEqual({ kind: 'cancelled', reason: 'swap_notice_stale' });
    expect(late.stand.pending()).toBeUndefined();
    const edge = await requestAt(NIGHT, { swapStatus: 'accepted' }, swap({ event: 'oncall.swap.accepted', startsAt: END - HOUR, endsAt: END + 12 * HOUR }));
    expect(edge.stand.notices().map((n) => n.createdAtMs)).toEqual([END]);
  });

  it('the person left the company during quiet hours: cancelled, nothing sent', async () => {
    const { stand } = await requestAt(NIGHT, {}, swap(), {
      between: (row, s) => {
        if (row.payload['hop'] === 2) s.world.members = [FROM];
      },
    });
    expect(stand.notices()).toEqual([]);
    expect(stand.outcomes.at(-1)?.outcome).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
  });
});

describe('T-369: shift reminders inside quiet hours', () => {
  // TO's shift starts Monday 2026-12-14 09:00 UTC (the second week of the layer [FROM, TO]); TO lives in UTC
  const SHIFT = Date.UTC(2026, 11, 14, 9);
  const reminder = (remindAt = SHIFT - 24 * HOUR): ShiftReminder => shiftReminderPayload({ userId: TO, scheduleId: SCHEDULE, layer: 'primary', shiftStart: SHIFT, remindAt });

  async function remind(remindAt: number, world: Partial<World>, options: Parameters<Stand['drain']>[0] = {}) {
    const stand = new Stand(remindAt, { timeZone: 'UTC', ...world });
    const parent = stand.produce(reminder(remindAt));
    stand.nowMs = remindAt;
    const first = await stand.handle(parent);
    await stand.drain(options);
    return { stand, first };
  }

  it('a reminder 24 h ahead that falls into quiet hours is delivered when they end', async () => {
    const { stand } = await remind(SHIFT - 24 * HOUR, { quiet: { from: '08:00', to: '12:00' } });
    expect(stand.notices().map((n) => n.createdAtMs)).toEqual([Date.UTC(2026, 11, 13, 12)]);
    expect(stand.notices()[0]?.payload['about']).toEqual(reminder());
  });

  it('the shift was given to somebody else meanwhile: not sent (shift_changed)', async () => {
    const { stand } = await remind(SHIFT - 24 * HOUR, { quiet: { from: '08:00', to: '12:00' } }, {
      between: (row, s) => {
        if (row.payload['hop'] === 2) s.world.layer = [TO, FROM];
      },
    });
    expect(stand.notices()).toEqual([]);
    expect(stand.outcomes.at(-1)?.outcome).toEqual({ kind: 'cancelled', reason: 'shift_changed' });
  });

  it('a schedule core cannot read leaves the reminder to be sent, reported (codes only)', async () => {
    const { stand } = await remind(SHIFT - 24 * HOUR, { quiet: { from: '08:00', to: '12:00' } }, {
      between: (_row, s) => {
        s.world.broken = true;
      },
    });
    expect(stand.notices()).toHaveLength(1);
    const problems = stand.logger.lines.filter((l) => l.event === 'notifier.notice_problems').flatMap((l) => l.fields['problems']);
    expect(problems).toContain('notifier.reminder_shift_unknown');
  });

  it('still no reminder for a shift that started more than 60 min before quiet hours end; exactly 60 min: sent', async () => {
    // a reminder written late (the shift was made at 06:00), quiet hours from 05:00
    const late = await remind(SHIFT - 3 * HOUR, { quiet: { from: '05:00', to: '10:01' } });
    expect(late.stand.notices()).toEqual([]);
    expect(late.stand.outcomes.at(-1)?.outcome).toEqual({ kind: 'cancelled', reason: 'reminder_stale' });
    const edge = await remind(SHIFT - 3 * HOUR, { quiet: { from: '05:00', to: '10:00' } });
    expect(edge.stand.notices().map((n) => n.createdAtMs)).toEqual([SHIFT + HOUR]);
  });

  it('a reminder row taken more than 60 min after the start is cancelled before anything is read', async () => {
    const stand = new Stand(SHIFT - HOUR, { timeZone: 'UTC', quiet: null });
    const parent = stand.produce(reminder(SHIFT - HOUR));
    stand.nowMs = SHIFT + HOUR + 1;
    expect(await stand.handle(parent)).toEqual({ kind: 'cancelled', reason: 'reminder_stale' });
    expect(stand.rows).toHaveLength(1);
    stand.nowMs = SHIFT + HOUR;
    expect(await stand.handle(parent)).toEqual({ kind: 'sent' });
  });
});

describe('T-369: redelivery and two workers send the notice once', () => {
  const NIGHT = Date.UTC(2026, 11, 9, 20);
  const END = Date.UTC(2026, 11, 10, 4);

  it('every row handled twice, by both workers: one hold per hop, one notice', async () => {
    const once = await requestAt(NIGHT);
    const twice = await requestAt(NIGHT, {}, swap(), { redeliver: true });
    expect(twice.stand.notices()).toHaveLength(1);
    expect(twice.stand.holds().map((h) => h.payload['hop'])).toEqual(once.stand.holds().map((h) => h.payload['hop']));
    expect(twice.stand.rows).toHaveLength(once.stand.rows.length);
  });

  it('an old copy of an earlier hop handled after the notice was written writes nothing (results out of order)', async () => {
    const { stand } = await requestAt(NIGHT);
    const count = stand.rows.length;
    const third = stand.holds().find((h) => h.payload['hop'] === 3)!;
    stand.nowMs = END + 5 * MIN;
    expect(await stand.handle(third, 1)).toEqual({ kind: 'sent' });
    // and before the end: the next hop exists already, so nothing is written either
    stand.nowMs = (third.dueAtMs ?? 0) + 1;
    expect(await stand.handle(third, 0)).toEqual({ kind: 'sent' });
    expect(stand.rows).toHaveLength(count);
    expect(stand.notices()).toHaveLength(1);
  });

  it('the parent planned again after its hold went on writes no second hold', async () => {
    const { stand } = await requestAt(NIGHT);
    const count = stand.rows.length;
    stand.nowMs = END + MIN;
    await stand.handle(stand.rows[0]!, 1);
    expect(stand.rows).toHaveLength(count);
  });
});

describe('T-369: critical alerts are unaffected', () => {
  const NIGHT = Date.UTC(2026, 11, 9, 20);

  it('a critical burn alert to the admins passes quiet hours at once and is never held', async () => {
    const stand = new Stand(NIGHT);
    const burn = sloBurnPayload({ audience: 'admins', sloId: SLO, ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: NIGHT - HOUR + MIN, at: NIGHT });
    const parent = stand.produce(burn);
    expect(await stand.handle(parent)).toEqual({ kind: 'sent' });
    expect(stand.holds()).toEqual([]);
    expect(stand.notices().map((n) => [n.createdAtMs, n.dueAtMs])).toEqual([[NIGHT, null]]);
  });

  it('a critical incident pages a person in quiet hours at once; a warning incident keeps the rule of before (no hold exists for incidents)', () => {
    const person: Person = {
      userId: TO,
      timeZone: 'Europe/Moscow',
      rules: (['critical', 'warning'] as const).map((severity) => ({ severity, steps: [{ channel: 'email', delayS: 0 }], quietHours: { from: '22:00', to: '07:00' }, onlyOnShift: false })),
      contacts: [{ id: CONTACT_TO, type: 'email', value: 'to@example.test', verifiedAtMs: NIGHT - HOUR }],
    };
    const recipient: Recipient = { type: 'user', userId: TO, via: null, muted: false };
    const plan = (severity: 'critical' | 'warning') =>
      planIncident({
        orgId: ORG,
        parentId: PARENT,
        subject: { type: 'incident', incidentId: REQUEST, envId: SCHEDULE, severity, reason: 'opened', audience: 'step0' },
        event: severity,
        severity,
        atMs: NIGHT,
        channels: [],
        routes: [],
        stepTargets: [{ type: 'user', userId: TO }],
        recipients: [recipient],
        people: new Map([[TO, person]]),
        onShift: new Set(),
        senders: new Set(['email'] as const),
        policy,
      });
    const critical = plan('critical');
    expect(critical.deliveries.map((d) => [d.payload.source, d.dueAtMs])).toEqual([['delivery', null]]);
    const warning = plan('warning');
    expect(warning.deliveries).toEqual([]);
    expect(warning.problems).toContain('notifier.step_beyond_max_wait');
  });
});

describe('T-369: the hold payload', () => {
  it('is read back exactly; a hop out of range, another source of `about` or a stray field is unreadable (fails closed)', () => {
    const hold = noticeHoldPayload(PARENT, 1, Date.UTC(2026, 11, 9), swap());
    expect(readMessage('notify', JSON.parse(JSON.stringify(hold)))).toEqual({ kind: 'notice_hold', payload: hold } satisfies Message);
    expect(readMessage('webhook', hold)).toBeNull();
    for (const bad of [{ ...hold, hop: 0 }, { ...hold, hop: 101 }, { ...hold, hop: 1.5 }, { ...hold, at: -1 }, { ...hold, extra: 1 }, { ...hold, parent: 'x' }, { ...hold, about: { ...swap(), source: 'digest' } }]) {
      expect(readMessage('notify', bad), JSON.stringify(bad)).toBeNull();
    }
    expect(() => noticeHoldPayload(PARENT, 101, 0, swap())).toThrow();
  });
});
