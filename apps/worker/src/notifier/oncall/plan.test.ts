// T-340: who gets a person-addressed message and through what (the pure part of the planner).
import { describe, expect, it } from 'vitest';
import type { ChannelRow, NotifierPolicy, Person } from '../core/audience.ts';
import { MAX_DELIVERIES_PER_MESSAGE, MAX_WAIT_MS } from '../core/params.ts';
import { type NoticeAbout, type NoticeChannel, NoticeSchema, oncallSwapPayload } from '../core/payload.ts';
import { digestPayload } from '../digest/payload.ts';
import { noticeKey, planChannelNotices, planPersonNotices, type PersonNoticeInput } from './plan.ts';

const PARENT = '41';
const FROM = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const TO = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const REQUEST = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const PUSH = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const MAIL = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const TG = '0190a1b2-c3d4-7e5f-8a9b-0000000000c3';
const UNVERIFIED = '0190a1b2-c3d4-7e5f-8a9b-0000000000c4';
const CH_MAIL = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const CH_HOOK = '0190a1b2-c3d4-7e5f-8a9b-0000000000d2';
const CH_TG = '0190a1b2-c3d4-7e5f-8a9b-0000000000d3';
const CH_OFF = '0190a1b2-c3d4-7e5f-8a9b-0000000000d4';
// 2026-12-09 12:00 UTC, a Wednesday
const AT = Date.UTC(2026, 11, 9, 12);
const VERIFIED = AT - 86_400_000;

const swap: NoticeAbout = oncallSwapPayload({
  event: 'oncall.swap.requested',
  userId: TO,
  requestId: REQUEST,
  scheduleId: SCHEDULE,
  fromUserId: FROM,
  toUserId: TO,
  startsAt: AT + 86_400_000,
  endsAt: AT + 2 * 86_400_000,
});
const digest: NoticeAbout = digestPayload({
  date: '2026-12-09',
  slotAt: AT,
  timezone: 'Europe/Moscow',
  sections: [],
  envs: [],
  moreEnvs: 0,
  sloWarnings: [],
  moreSloWarnings: 0,
  sloSkipped: 0,
  sloUnavailable: false,
});

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

const contacts = [
  { id: PUSH, type: 'push', value: 'device', verifiedAtMs: VERIFIED },
  { id: MAIL, type: 'email', value: 'to@example.test', verifiedAtMs: VERIFIED },
  { id: TG, type: 'telegram', value: '555', verifiedAtMs: VERIFIED },
  { id: UNVERIFIED, type: 'email', value: 'old@example.test', verifiedAtMs: null },
];

function person(over: Partial<Person> = {}): Person {
  return { userId: TO, timeZone: 'UTC', rules: [], contacts, ...over };
}

function input(over: Partial<PersonNoticeInput> = {}): PersonNoticeInput {
  return {
    parentId: PARENT,
    about: swap,
    people: [person()],
    severity: 'warning',
    atMs: AT,
    onShift: new Set(),
    channels: new Set<NoticeChannel>(['email', 'push']),
    policy,
    ...over,
  };
}

const rule = (steps: readonly { channel: 'push' | 'email' | 'telegram'; delayS: number }[], over: Record<string, unknown> = {}) => ({
  severity: 'warning' as const,
  steps,
  quietHours: null,
  onlyOnShift: false,
  ...over,
});

describe('planPersonNotices', () => {
  it('follows the personal rule of the severity: each step on its delay, every verified contact of its channel, a valid notice each', () => {
    const plan = planPersonNotices(input({ people: [person({ rules: [rule([{ channel: 'push', delayS: 0 }, { channel: 'email', delayS: 300 }])] })] }));
    expect(plan.problems).toEqual([]);
    expect(plan.deliveries.map((d) => [d.payload.channel, d.payload.target, d.dueAtMs])).toEqual([
      ['push', { type: 'contact', userId: TO, contactId: PUSH }, null],
      ['email', { type: 'contact', userId: TO, contactId: MAIL }, AT + 300_000],
    ]);
    for (const d of plan.deliveries) {
      expect(NoticeSchema.parse(d.payload)).toEqual(d.payload);
      expect(d.payload).toMatchObject({ v: 1, source: 'notice', parent: PARENT, about: swap });
    }
    expect(new Set(plan.deliveries.map((d) => d.payload.key)).size).toBe(2);
  });

  it('a rule of the other severity does not apply: the critical rule of a burn alert, the warning rule of a notice', () => {
    const rules = [rule([{ channel: 'email', delayS: 0 }]), rule([{ channel: 'push', delayS: 0 }], { severity: 'critical' })];
    expect(planPersonNotices(input({ people: [person({ rules })] })).deliveries.map((d) => d.payload.channel)).toEqual(['email']);
    expect(planPersonNotices(input({ people: [person({ rules })], severity: 'critical' })).deliveries.map((d) => d.payload.channel)).toEqual(['push']);
  });

  it('without a rule: every verified contact at once (NotifierPolicy.withoutRule), or nothing and the problem', () => {
    const all = planPersonNotices(input());
    expect(all.deliveries.map((d) => [d.payload.channel, d.dueAtMs])).toEqual([
      ['push', null],
      ['email', null],
    ]);
    // telegram has no sender in this deployment: reported, never written
    expect(all.problems).toEqual(['notifier.channel_unsupported.telegram']);
    const none = planPersonNotices(input({ policy: { ...policy, withoutRule: 'nothing' } }));
    expect(none.deliveries).toEqual([]);
    expect(none.problems).toEqual(['notifier.person_no_rule']);
    const noContact = planPersonNotices(input({ people: [person({ contacts: [contacts[3]!] })] }));
    expect(noContact.deliveries).toEqual([]);
    expect(noContact.problems).toEqual(['notifier.person_without_contact']);
  });

  it('quiet hours postpone a warning step to their end; past the 60 min wait it is left out and reported', () => {
    const quiet = (to: string) => [rule([{ channel: 'email', delayS: 0 }], { quietHours: { from: '11:00', to } })];
    const soon = planPersonNotices(input({ people: [person({ rules: quiet('12:30') })] }));
    expect(soon.deliveries.map((d) => d.dueAtMs)).toEqual([Date.UTC(2026, 11, 9, 12, 30)]);
    const exactly = planPersonNotices(input({ people: [person({ rules: quiet('13:00') })] }));
    expect(exactly.deliveries.map((d) => d.dueAtMs)).toEqual([AT + MAX_WAIT_MS]);
    const late = planPersonNotices(input({ people: [person({ rules: quiet('13:01') })] }));
    expect(late.deliveries).toEqual([]);
    expect(late.problems).toEqual(['notifier.step_beyond_max_wait']);
    // a critical burn alert passes quiet hours
    const critical = planPersonNotices(input({ severity: 'critical', people: [person({ rules: quiet('20:00').map((r) => ({ ...r, severity: 'critical' as const })) })] }));
    expect(critical.deliveries.map((d) => d.dueAtMs)).toEqual([null]);
  });

  it('the person is named directly: only_on_shift mutes them only when Q-30 says so', () => {
    const people = [person({ rules: [rule([{ channel: 'email', delayS: 0 }], { onlyOnShift: true })] })];
    expect(planPersonNotices(input({ people })).deliveries).toHaveLength(1);
    const muting = { ...policy, shiftAndQuiet: { ...policy.shiftAndQuiet, onlyOnShiftMutesDirectlyNamed: true } };
    expect(planPersonNotices(input({ people, policy: muting })).problems).toEqual(['notifier.person_not_on_shift']);
    expect(planPersonNotices(input({ people, policy: muting, onShift: new Set([TO]) })).deliveries).toHaveLength(1);
  });

  it('nobody to tell is a problem, and a bad zone or rule is reported but never stops the notice', () => {
    expect(planPersonNotices(input({ people: [] })).problems).toEqual(['notifier.no_person']);
    const odd = planPersonNotices(input({ people: [person({ timeZone: 'Mars/Base', rules: [rule([{ channel: 'email', delayS: 0 }], { quietHours: { from: '11:00', to: '13:00' } })] })] }));
    expect(odd.deliveries).toHaveLength(1);
    expect(odd.problems).toContain('plan.invalid_time_zone');
  });

  it('the keys are unique per person, contact and step and never collide across values', () => {
    expect(noticeKey('1', 'user:a:b', 0)).not.toBe(noticeKey('1', 'user:a:b', 1));
    expect(noticeKey('1', 'a|1:b', 0)).not.toBe(noticeKey('1|1:a', 'b', 0));
    for (const bad of [-1, 0.5, Number.NaN]) expect(() => noticeKey('1', 'x', bad)).toThrow(RangeError);
  });
});

describe('planChannelNotices', () => {
  const channels: ChannelRow[] = [
    { id: CH_MAIL, type: 'email', enabled: true, config: { addresses: ['ops@example.test', 'cto@example.test', 'ops@example.test'] } },
    { id: CH_HOOK, type: 'webhook', enabled: true, config: { url: 'https://hooks.example.test' } },
    { id: CH_TG, type: 'telegram', enabled: true, config: { chat_id: '-100123' } },
    { id: CH_OFF, type: 'email', enabled: false, config: { addresses: ['off@example.test'] } },
  ];
  const routes = [
    { event: 'digest' as const, channelId: CH_MAIL },
    { event: 'digest' as const, channelId: CH_HOOK },
    { event: 'digest' as const, channelId: CH_OFF },
    { event: 'critical' as const, channelId: CH_TG },
  ];

  it('the digest goes to every address of the email channels routed to `digest`, one notice each; a webhook takes none (reported)', () => {
    const plan = planChannelNotices({ parentId: PARENT, about: digest, event: 'digest', routes, channels, deliverable: new Set(['email', 'push']) });
    expect(plan.deliveries.map((d) => d.payload.target)).toEqual([
      { type: 'channel', channelId: CH_MAIL, address: 'ops@example.test' },
      { type: 'channel', channelId: CH_MAIL, address: 'cto@example.test' },
    ]);
    expect(plan.deliveries.every((d) => d.payload.channel === 'email' && d.dueAtMs === null)).toBe(true);
    expect(plan.problems).toEqual(['notifier.channel_unsupported.webhook']);
    for (const d of plan.deliveries) expect(NoticeSchema.safeParse(d.payload).success).toBe(true);
  });

  it('the critical route of a burn alert: a telegram chat only where telegram has a sender', () => {
    const off = planChannelNotices({ parentId: PARENT, about: digest, event: 'critical', routes, channels, deliverable: new Set(['email']) });
    expect(off.deliveries).toEqual([]);
    expect(off.problems).toEqual(['notifier.channel_unsupported.telegram']);
    const on = planChannelNotices({ parentId: PARENT, about: digest, event: 'critical', routes, channels, deliverable: new Set(['telegram']) });
    expect(on.deliveries.map((d) => [d.payload.channel, d.payload.target])).toEqual([['telegram', { type: 'channel', channelId: CH_TG }]]);
  });

  it('nothing routed, a stale route and a malformed channel are reported', () => {
    const none = planChannelNotices({ parentId: PARENT, about: digest, event: 'digest', routes: [], channels, deliverable: new Set(['email']) });
    expect(none).toEqual({ deliveries: [], problems: ['notifier.no_channel.digest'] });
    const stale = planChannelNotices({ parentId: PARENT, about: digest, event: 'digest', routes: [{ event: 'digest', channelId: FROM }], channels, deliverable: new Set(['email']) });
    expect(stale.problems).toEqual(['notifier.route_to_unknown_channel', 'notifier.no_channel.digest']);
    const broken = planChannelNotices({
      parentId: PARENT,
      about: digest,
      event: 'digest',
      routes: [{ event: 'digest', channelId: CH_MAIL }],
      channels: [{ id: CH_MAIL, type: 'email', enabled: true, config: { addresses: 'ops@example.test' } }],
      deliverable: new Set(['email']),
    });
    expect(broken.deliveries).toEqual([]);
    expect(broken.problems).toEqual(['notifier.email_channel_malformed']);
  });

  it('at most MAX_DELIVERIES_PER_MESSAGE notices; the rest is reported', () => {
    const many: ChannelRow[] = Array.from({ length: 30 }, (_, n) => ({
      id: `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, '0')}`,
      type: 'email',
      enabled: true,
      config: { addresses: Array.from({ length: 20 }, (_, m) => `a${String(m)}@n${String(n)}.example.test`) },
    }));
    const plan = planChannelNotices({
      parentId: PARENT,
      about: digest,
      event: 'digest',
      routes: many.map((c) => ({ event: 'digest' as const, channelId: c.id })),
      channels: many,
      deliverable: new Set(['email']),
    });
    expect(plan.deliveries).toHaveLength(MAX_DELIVERIES_PER_MESSAGE);
    expect(plan.problems).toEqual(['notifier.too_many_deliveries']);
  });
});
