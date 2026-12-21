// T-340: the person-addressed planner turns a swap notice, a shift reminder, a digest and a burn alert into notices (child rows).
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from '../core/audience.ts';
import type { TakenRow } from '../core/consumer.ts';
import { type Answer, fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { type Message, oncallSwapPayload, readMessage } from '../core/payload.ts';
import { digestPayload, shiftReminderPayload, sloBurnPayload } from '../digest/payload.ts';
import { INTERIM_PERSON_NOTICE_POLICY, SWAP_NOTICE_WINDOW_AFTER_START_MS } from './params.ts';
import { PersonNoticePlanner, swapNoticeStale } from './planner.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const FROM = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const TO = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const ADMIN = '0190a1b2-c3d4-7e5f-8a9b-0000000000a3';
const REQUEST = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const SLO = '0190a1b2-c3d4-7e5f-8a9b-000000000005';
const CHANNEL = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const CONTACT_TO = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const CONTACT_FROM = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const CONTACT_ADMIN = '0190a1b2-c3d4-7e5f-8a9b-0000000000c3';
const NOW = Date.UTC(2026, 11, 9, 12);
const HOUR = 3_600_000;

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

const swap = (over: { event?: 'oncall.swap.requested' | 'oncall.swap.accepted' | 'oncall.swap.expired'; userId?: string; startsAt?: number; endsAt?: number } = {}) =>
  oncallSwapPayload({
    event: over.event ?? 'oncall.swap.requested',
    userId: over.userId ?? TO,
    requestId: REQUEST,
    scheduleId: SCHEDULE,
    fromUserId: FROM,
    toUserId: TO,
    startsAt: over.startsAt ?? NOW + 24 * HOUR,
    endsAt: over.endsAt ?? NOW + 48 * HOUR,
  });

const digest = digestPayload({
  date: '2026-12-09',
  slotAt: NOW,
  timezone: 'Europe/Moscow',
  sections: [],
  envs: [],
  moreEnvs: 0,
  sloWarnings: [],
  moreSloWarnings: 0,
  sloSkipped: 0,
  sloUnavailable: false,
});

const burn = (audience: 'critical_route' | 'admins') =>
  sloBurnPayload({ audience, sloId: SLO, ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: NOW - HOUR + 60_000, at: NOW });

interface World {
  readonly members?: readonly string[];
  readonly admins?: readonly string[];
  /** A weekly schedule whose primary layer lists these people (rotation order); none by default. */
  readonly layer?: readonly string[];
  /** Everybody told has an only-on-shift rule for warnings. */
  readonly onlyOnShift?: boolean;
}

/** The statements of load.ts and planner.ts, answering only for the people asked for. */
function answer(world: World = {}): Answer {
  const members = world.members ?? [FROM, TO, ADMIN];
  const contacts = [
    { user_id: FROM, id: CONTACT_FROM, type: 'email', value: 'from@example.test', verified_at: new Date(NOW - HOUR) },
    { user_id: TO, id: CONTACT_TO, type: 'email', value: 'to@example.test', verified_at: new Date(NOW - HOUR) },
    { user_id: ADMIN, id: CONTACT_ADMIN, type: 'push', value: 'device', verified_at: new Date(NOW - HOUR) },
  ];
  const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
  return (sql, values) => {
    // the members among the ids asked (load.ts membersAmong), else the admins of the company (loadCompanyAdmins)
    if (sql.includes('FROM memberships WHERE') && sql.includes('user_id = ANY')) return members.filter((id) => asked(values[1]).includes(id)).map((user_id) => ({ user_id }));
    if (sql.includes('FROM memberships WHERE')) return (world.admins ?? [ADMIN]).map((user_id) => ({ user_id }));
    if (world.layer !== undefined && sql.includes('FROM schedules')) {
      return [{ id: SCHEDULE, timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00:00', anchor_date: '2026-12-07', same_person_both_layers: true }];
    }
    if (world.layer !== undefined && sql.includes('FROM schedule_layers')) {
      return [{ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: world.layer, offset_days: 0, restrictions: null }];
    }
    if (world.onlyOnShift === true && sql.includes('FROM user_rules')) {
      return asked(values[1]).map((user_id) => ({ user_id, severity: 'warning', steps: [{ channel: 'email', delay_s: 0 }], quiet_hours: null, only_on_shift: true }));
    }
    if (sql.includes('FROM users u')) return members.filter((id) => asked(values[1]).includes(id)).map((id) => ({ id, timezone: 'UTC' }));
    if (sql.includes('FROM user_contacts')) return contacts.filter((c) => asked(values[0]).includes(c.user_id));
    if (sql.includes('FROM notification_channels')) return [{ id: CHANNEL, type: 'email', enabled: true, config: { addresses: ['ops@example.test'] } }];
    if (sql.includes('FROM routes')) return [{ event: 'digest', channel_id: CHANNEL }, { event: 'critical', channel_id: CHANNEL }];
    return undefined;
  };
}

function row(message: Message, nowMs = NOW): TakenRow {
  return { orgId: ORG, id: '40', kind: 'notify', message, attempts: 0, maxAttempts: 5, createdAtMs: NOW, dueAtMs: null, nowMs };
}

async function plan(message: Message, world: World = {}, nowMs = NOW) {
  const { query, statements } = fakeQuery(() => nowMs, answer(world));
  const logger = memoryLogger();
  const tenant = fakeTenant(query);
  const planner = new PersonNoticePlanner({ app: tenant, logger, policy, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email', 'push']) });
  const outcome = await planner.handle(row(message, nowMs));
  const inserts = statements.filter((s) => s.sql.startsWith('INSERT INTO outbox'));
  const written = inserts.map((s) => readMessage(String(s.values[1]), JSON.parse(String(s.values[2]))));
  return { outcome, written, inserts, logger, statements, tenant };
}

const targets = (written: readonly (Message | null)[]) => written.map((m) => (m?.kind === 'notice' ? m.payload.target : null));

describe('PersonNoticePlanner', () => {
  it('a swap request tells the person asked; the notice is a readable notify row that carries the swap', async () => {
    const { outcome, written, inserts, logger, tenant } = await plan({ kind: 'oncall_swap', payload: swap() });
    expect(outcome).toEqual({ kind: 'sent' });
    expect(tenant.orgs).toEqual([ORG]);
    expect(inserts.map((s) => s.values[1])).toEqual(['notify']);
    expect(written).toHaveLength(1);
    expect(written[0]?.kind).toBe('notice');
    expect(written[0]?.payload).toMatchObject({ parent: '40', channel: 'email', about: swap(), target: { type: 'contact', userId: TO, contactId: CONTACT_TO } });
    expect(logger.lines.find((l) => l.event === 'notifier.notices')?.fields).toEqual({ orgId: ORG, outboxId: '40', kind: 'oncall_swap', deliveries: 1, written: 1 });
  });

  it('an accepted swap is two rows (one per person): each row tells its own person; expired tells the person who asked', async () => {
    const toFrom = await plan({ kind: 'oncall_swap', payload: swap({ event: 'oncall.swap.accepted', userId: FROM }) });
    const toTo = await plan({ kind: 'oncall_swap', payload: swap({ event: 'oncall.swap.accepted', userId: TO }) });
    expect(targets(toFrom.written)).toEqual([{ type: 'contact', userId: FROM, contactId: CONTACT_FROM }]);
    expect(targets(toTo.written)).toEqual([{ type: 'contact', userId: TO, contactId: CONTACT_TO }]);
    const expired = await plan({ kind: 'oncall_swap', payload: swap({ event: 'oncall.swap.expired', userId: FROM, startsAt: NOW - 60_000 }) });
    expect(targets(expired.written)).toEqual([{ type: 'contact', userId: FROM, contactId: CONTACT_FROM }]);
  });

  it('owner question m3: no notice for a shift that started more than the window ago or has ended (cancelled, logged, nothing read)', async () => {
    const window = SWAP_NOTICE_WINDOW_AFTER_START_MS;
    const atEdge = await plan({ kind: 'oncall_swap', payload: swap({ event: 'oncall.swap.expired', userId: FROM, startsAt: NOW - window }) });
    expect(atEdge.outcome).toEqual({ kind: 'sent' });
    expect(atEdge.written).toHaveLength(1);
    const past = await plan({ kind: 'oncall_swap', payload: swap({ event: 'oncall.swap.expired', userId: FROM, startsAt: NOW - window - 1 }) });
    expect(past.outcome).toEqual({ kind: 'cancelled', reason: 'swap_notice_stale' });
    expect(past.statements).toEqual([]);
    expect(past.logger.events()).toEqual(['notifier.swap_notice_stale']);
    const ended = await plan({ kind: 'oncall_swap', payload: swap({ startsAt: NOW - 30 * 60_000, endsAt: NOW }) });
    expect(ended.outcome).toEqual({ kind: 'cancelled', reason: 'swap_notice_stale' });
  });

  it('swapNoticeStale: boundaries and a clock that is not a number', () => {
    const s = { startsAt: NOW, endsAt: NOW + HOUR * 2 };
    expect(swapNoticeStale(s, NOW - 1, HOUR)).toBe(false);
    expect(swapNoticeStale(s, NOW + HOUR, HOUR)).toBe(false);
    expect(swapNoticeStale(s, NOW + HOUR + 1, HOUR)).toBe(true);
    expect(swapNoticeStale({ startsAt: NOW, endsAt: NOW + 10 }, NOW + 9, HOUR)).toBe(false);
    expect(swapNoticeStale({ startsAt: NOW, endsAt: NOW + 10 }, NOW + 10, HOUR)).toBe(true);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) expect(swapNoticeStale(s, bad, HOUR)).toBe(true);
  });

  it('a person who is no longer a member gets nothing: the row is cancelled and no notice written', async () => {
    const gone = await plan({ kind: 'oncall_swap', payload: swap() }, { members: [FROM] });
    expect(gone.outcome).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    expect(gone.inserts).toEqual([]);
    const reminder = shiftReminderPayload({ userId: TO, scheduleId: SCHEDULE, layer: 'primary', shiftStart: NOW + 24 * HOUR, remindAt: NOW });
    expect((await plan({ kind: 'shift_reminder', payload: reminder }, { members: [] })).outcome).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
  });

  it('a shift reminder goes to the person reminded by their contacts', async () => {
    const reminder = shiftReminderPayload({ userId: TO, scheduleId: SCHEDULE, layer: 'secondary', shiftStart: NOW + 24 * HOUR, remindAt: NOW });
    const { outcome, written } = await plan({ kind: 'shift_reminder', payload: reminder });
    expect(outcome).toEqual({ kind: 'sent' });
    expect(targets(written)).toEqual([{ type: 'contact', userId: TO, contactId: CONTACT_TO }]);
  });

  it('the digest goes to the channels routed to `digest`, the burn alert to those routed to `critical`', async () => {
    const d = await plan({ kind: 'digest', payload: digest });
    expect(targets(d.written)).toEqual([{ type: 'channel', channelId: CHANNEL, address: 'ops@example.test' }]);
    const b = await plan({ kind: 'slo_burn', payload: burn('critical_route') });
    expect(targets(b.written)).toEqual([{ type: 'channel', channelId: CHANNEL, address: 'ops@example.test' }]);
    expect(b.statements.some((s) => s.sql.includes('FROM memberships'))).toBe(false);
  });

  it('a burn alert with the audience `admins` goes to the admins of the whole company by their critical rule; none is cancelled', async () => {
    const b = await plan({ kind: 'slo_burn', payload: burn('admins') });
    expect(targets(b.written)).toEqual([{ type: 'contact', userId: ADMIN, contactId: CONTACT_ADMIN }]);
    expect(b.statements.find((s) => s.sql.includes('FROM memberships WHERE'))?.sql).toContain("scope_kind = 'all'");
    expect((await plan({ kind: 'slo_burn', payload: burn('admins') }, { admins: [] })).outcome).toEqual({ kind: 'cancelled', reason: 'no_admins' });
  });

  it('a run again writes only the notices that are missing (by key)', async () => {
    const first = await plan({ kind: 'digest', payload: digest });
    const key = first.written[0]?.kind === 'notice' ? first.written[0].payload.key : '';
    const { query, statements } = fakeQuery(
      () => NOW,
      (sql, values) => (sql.includes("payload->>'key'") ? [{ key }] : answer()(sql, values)),
    );
    const logger = memoryLogger();
    const planner = new PersonNoticePlanner({ app: fakeTenant(query), logger, policy, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email']) });
    expect(await planner.handle(row({ kind: 'digest', payload: digest }))).toEqual({ kind: 'sent' });
    expect(statements.filter((s) => s.sql.startsWith('INSERT INTO outbox'))).toEqual([]);
    expect(logger.lines.find((l) => l.event === 'notifier.notices')?.fields).toMatchObject({ deliveries: 1, written: 0 });
    // the lookup of existing children reads every kind of child, notices and holds (T-369) included
    expect(statements.find((s) => s.sql.includes("payload->>'key'"))?.sql).toContain("IN ('delivery', 'notice', 'notice_hold')");
  });

  it('refuses every message it does not plan, and a malformed policy at construction', async () => {
    const { outcome, statements } = await plan({ kind: 'delivery', payload: { v: 1, source: 'delivery', parent: '1', key: 'k', channel: 'email', event: 'critical', subject: { type: 'round_invalid', checkId: ORG, envId: ORG, roundAt: NOW, field: 'x' }, target: { type: 'channel', channelId: ORG, address: 'a@example.test' }, cancelOnAck: false } });
    expect(outcome).toEqual({ kind: 'failed', reason: 'not_a_person_message' });
    expect(statements).toEqual([]);
    const { query } = fakeQuery(() => NOW);
    for (const notices of [
      { noticeRule: 'loud' as 'warning', swapNoticeWindowMs: HOUR },
      { noticeRule: 'warning' as const, swapNoticeWindowMs: Number.NaN },
      { noticeRule: 'warning' as const, swapNoticeWindowMs: -1 },
      { noticeRule: 'warning' as const, swapNoticeWindowMs: 25 * HOUR },
    ]) {
      expect(() => new PersonNoticePlanner({ app: fakeTenant(query), logger: memoryLogger(), policy, notices, channels: new Set(['email']) })).toThrow(RangeError);
    }
  });

  it('logs ids and codes only: no address, no name, no payload', async () => {
    const { logger } = await plan({ kind: 'digest', payload: digest }, {});
    const noRoute = await plan({ kind: 'slo_burn', payload: burn('admins') }, { admins: [FROM] });
    expect(JSON.stringify([...logger.lines, ...noRoute.logger.lines])).not.toMatch(/example\.test|Moscow|device/);
  });
});

// T-335: on shift for a person's only-on-shift rule is read as the escalation and GET /me/shift read it: a layer member who left the
// company is on vacation and the next member covers, so the cover is on shift; the one who left is told nothing.
describe('PersonNoticePlanner: members who left (T-335)', () => {
  const muting: NotifierPolicy = { ...policy, shiftAndQuiet: { ...policy.shiftAndQuiet, onlyOnShiftMutesDirectlyNamed: true } };
  const reminder = (userId: string) => shiftReminderPayload({ userId, scheduleId: SCHEDULE, layer: 'primary', shiftStart: NOW + 24 * HOUR, remindAt: NOW });

  async function told(userId: string, world: World) {
    const { query, statements } = fakeQuery(() => NOW, answer({ onlyOnShift: true, layer: [FROM, TO], ...world }));
    const logger = memoryLogger();
    const planner = new PersonNoticePlanner({ app: fakeTenant(query), logger, policy: muting, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email']) });
    const outcome = await planner.handle(row({ kind: 'shift_reminder', payload: reminder(userId) }));
    const written = statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => readMessage(String(s.values[1]), JSON.parse(String(s.values[2]))));
    const problems = logger.lines.find((l) => l.event === 'notifier.notice_problems')?.fields['problems'];
    return { outcome, targets: targets(written), problems: Array.isArray(problems) ? problems : [] };
  }

  it('control: while FROM is a member FROM is on call, and the only-on-shift rule of TO mutes the notice', async () => {
    const off = await told(TO, { members: [FROM, TO, ADMIN] });
    expect(off.targets).toEqual([]);
    expect(off.problems).toEqual(['notifier.person_not_on_shift']);
    expect((await told(FROM, { members: [FROM, TO, ADMIN] })).targets).toEqual([{ type: 'contact', userId: FROM, contactId: CONTACT_FROM }]);
  });

  it('FROM left: TO covers and is on shift, so the notice reaches TO; FROM gets nothing', async () => {
    const cover = await told(TO, { members: [TO, ADMIN] });
    expect(cover.outcome).toEqual({ kind: 'sent' });
    expect(cover.targets).toEqual([{ type: 'contact', userId: TO, contactId: CONTACT_TO }]);
    expect(cover.problems).toEqual([]);
    const gone = await told(FROM, { members: [TO, ADMIN] });
    expect(gone).toMatchObject({ outcome: { kind: 'cancelled', reason: 'recipient_gone' }, targets: [] });
  });

  it('a schedule core cannot use is reported with the notice problems (codes only)', async () => {
    const { query } = fakeQuery(() => NOW, (sql, values) =>
      sql.includes('FROM schedules') ? [{ id: SCHEDULE, timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00:00', anchor_date: '2026-12-07', same_person_both_layers: null }] : answer({ layer: [FROM, TO] })(sql, values),
    );
    const logger = memoryLogger();
    const planner = new PersonNoticePlanner({ app: fakeTenant(query), logger, policy, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email']) });
    expect(await planner.handle(row({ kind: 'shift_reminder', payload: reminder(TO) }))).toEqual({ kind: 'sent' });
    expect(logger.lines.find((l) => l.event === 'notifier.notice_problems')?.fields['problems']).toEqual(['notifier.schedule_problems', 'notifier.schedule_unreadable']);
  });
});
