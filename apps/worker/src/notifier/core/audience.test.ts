import { randomBytes } from 'node:crypto';
import type { Recipient } from '@dozor/core/oncall';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import type { TelegramFetch } from '../telegram/api.ts';
import { TelegramSender } from '../telegram/sender.ts';
import type { ChatProblemStore } from '../telegram/state.ts';
import {
  type ChannelRow,
  emailAddresses,
  hearsRecovery,
  type IncidentPlanInput,
  type NotifierPolicy,
  type Person,
  planAdminPage,
  planIncident,
  SHARED_BOT_INTERIM_Q114,
  type SharedBotUse,
  sharedBotTokenFor,
} from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from './fakes.test-support.ts';
import { eventOf, stepIndexOf } from './fanout.ts';
import { INTERIM_NOTIFIER_POLICY, RECOVERY_WITHOUT_CHOICE_INTERIM } from './params.ts';
import { type Delivery, DeliverySchema, kindOf, readMessage, roundInvalidPayload } from './payload.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const ENV = '01890000-0000-7000-8000-000000000003';
const MAIL = '01890000-0000-7000-8000-0000000000a1';
const HOOK = '01890000-0000-7000-8000-0000000000a2';
const TG = '01890000-0000-7000-8000-0000000000a3';
const USER = '01890000-0000-7000-8000-0000000000b1';
const CONTACT = '01890000-0000-7000-8000-0000000000c1';
const AT = Date.UTC(2026, 11, 5, 12, 0);

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: 'deliver',
};

const channels: ChannelRow[] = [
  { id: MAIL, type: 'email', enabled: true, config: { addresses: ['ops@example.test', 'cto@example.test', 'ops@example.test'] } },
  { id: HOOK, type: 'webhook', enabled: true, config: { url: 'https://hooks.example.test/x' } },
  { id: TG, type: 'telegram', enabled: true, config: { chat_id: '1' } },
];

const person = (over: Partial<Person> = {}): Person => ({
  userId: USER,
  timeZone: 'Europe/Berlin',
  rules: [],
  contacts: [{ id: CONTACT, type: 'email', value: 'me@example.test', verifiedAtMs: AT - 1000 }],
  recovery: null,
  ...over,
});

const user: Recipient = { type: 'user', userId: USER, via: null, muted: false };

const input = (over: Partial<IncidentPlanInput> = {}): IncidentPlanInput => ({
  orgId: ORG,
  parentId: '41',
  subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' },
  event: 'critical',
  severity: 'critical',
  atMs: AT,
  channels,
  routes: [
    { event: 'critical', channelId: MAIL },
    { event: 'critical', channelId: HOOK },
    { event: 'critical', channelId: TG },
  ],
  stepTargets: [{ type: 'user', userId: USER }],
  recipients: [user],
  people: new Map([[USER, person()]]),
  onShift: new Set(),
  senders: new Set(['email', 'webhook'] as const),
  policy,
  ...over,
});

describe('planIncident', () => {
  it('one delivery per address of an email channel, one per webhook channel, one per contact; all valid payloads', () => {
    const plan = planIncident(input());
    const targets = plan.deliveries.map((d) => [d.payload.channel, d.payload.target.type === 'channel' ? (d.payload.target.address ?? 'hook') : 'contact']);
    expect(targets).toEqual([
      ['email', 'ops@example.test'],
      ['email', 'cto@example.test'],
      ['webhook', 'hook'],
      ['email', 'contact'],
    ]);
    for (const d of plan.deliveries) expect(DeliverySchema.parse(d.payload)).toEqual(d.payload);
    expect(new Set(plan.deliveries.map((d) => d.payload.key)).size).toBe(4);
    // a channel without a sender is reported, never silently dropped
    expect(plan.problems).toContain('notifier.channel_unsupported.telegram');
  });

  it('personal steps keep their delays as due times; later steps are cancelled by an ack', () => {
    const rules = [{ severity: 'critical' as const, steps: [{ channel: 'email' as const, delayS: 0 }, { channel: 'email' as const, delayS: 300 }], quietHours: null, onlyOnShift: false }];
    const plan = planIncident(input({ people: new Map([[USER, person({ rules })]]), routes: [] }));
    expect(plan.deliveries.map((d) => [d.dueAtMs, d.payload.cancelOnAck])).toEqual([
      [null, false],
      [AT + 300_000, true],
    ]);
  });

  it('a step beyond the maximum wait of Q-52 is not written but reported', () => {
    const rules = [{ severity: 'critical' as const, steps: [{ channel: 'email' as const, delayS: 3600 }], quietHours: null, onlyOnShift: false }];
    const ok = planIncident(input({ people: new Map([[USER, person({ rules })]]), routes: [] }));
    expect(ok.deliveries.map((d) => d.dueAtMs)).toEqual([AT + 3_600_000]);
    // 61 minutes is over the personal limit of Q-52: core leaves the step out and reports the rule
    const late = [{ ...rules[0]!, steps: [{ channel: 'email' as const, delayS: 3660 }] }];
    const plan = planIncident(input({ people: new Map([[USER, person({ rules: late })]]), routes: [] }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('rule.step.delay_too_large');
  });

  it('a muted recipient, an unverified contact and a person without a rule (policy nothing) get nothing', () => {
    expect(planIncident(input({ routes: [], recipients: [{ ...user, muted: true }] })).deliveries).toEqual([]);
    const unverified = person({ contacts: [{ id: CONTACT, type: 'email', value: 'me@example.test', verifiedAtMs: null }] });
    expect(planIncident(input({ routes: [], people: new Map([[USER, unverified]]) })).deliveries).toEqual([]);
    const plan = planIncident(input({ routes: [], policy: { ...policy, withoutRule: 'nothing' } }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('notifier.person_no_rule');
  });

  it('T-268: a snoozed person gets nothing and is reported; the company channels and the other people are paged as before', () => {
    const OTHER = '01890000-0000-7000-8000-0000000000b2';
    const OTHER_CONTACT = '01890000-0000-7000-8000-0000000000c2';
    const other = person({ userId: OTHER, contacts: [{ id: OTHER_CONTACT, type: 'email', value: 'other@example.test', verifiedAtMs: AT - 1000 }] });
    const both = { recipients: [user, { ...user, userId: OTHER }], people: new Map([[USER, person()], [OTHER, other]]) };
    const contactsOf = (plan: ReturnType<typeof planIncident>) => plan.deliveries.flatMap((d) => (d.payload.target.type === 'contact' ? [d.payload.target.userId] : []));
    const channelsOf = (plan: ReturnType<typeof planIncident>) => plan.deliveries.filter((d) => d.payload.target.type === 'channel').length;
    const all = planIncident(input(both));
    expect(contactsOf(all)).toEqual([USER, OTHER]);
    const snoozed = planIncident(input({ ...both, snoozed: new Set([USER]) }));
    expect(contactsOf(snoozed)).toEqual([OTHER]);
    expect(channelsOf(snoozed)).toBe(channelsOf(all));
    expect(snoozed.problems).toContain('notifier.person_snoozed');
    // an empty set and a set of somebody else change nothing
    expect(contactsOf(planIncident(input({ ...both, snoozed: new Set() })))).toEqual([USER, OTHER]);
    expect(planIncident(input({ ...both, snoozed: new Set() })).problems).not.toContain('notifier.person_snoozed');
    // the only person of the step snoozed: the routes of the company still get the message
    const alone = planIncident(input({ snoozed: new Set([USER]) }));
    expect(contactsOf(alone)).toEqual([]);
    expect(channelsOf(alone)).toBe(3);
  });

  it('nothing to route is reported as no_channel', () => {
    const plan = planIncident(input({ routes: [], recipients: [], stepTargets: null }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems.some((p) => p.startsWith('notifier.no_channel'))).toBe(true);
  });

  it('a disabled channel and a malformed email config send nothing there', () => {
    const plan = planIncident(
      input({
        recipients: [],
        channels: [
          { ...channels[0]!, enabled: false },
          { id: HOOK, type: 'email', enabled: true, config: { addresses: 'x' } },
        ],
        routes: [
          { event: 'critical', channelId: MAIL },
          { event: 'critical', channelId: HOOK },
        ],
      }),
    );
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('notifier.email_channel_malformed');
  });
});

describe('T-364: a push channel of the company (the handoff names nobody it reaches, owner question)', () => {
  const PUSH = '01890000-0000-7000-8000-0000000000a4';
  const PUSH_CONTACT = '01890000-0000-7000-8000-0000000000c4';
  const pushChannel: ChannelRow = { id: PUSH, type: 'push', enabled: true, config: {} };
  const allSenders = new Set(['email', 'webhook', 'push', 'telegram'] as const);
  const shape = (plan: ReturnType<typeof planIncident>) =>
    plan.deliveries.map((d) => [d.payload.channel, d.payload.target.type === 'channel' ? d.payload.target.channelId : d.payload.target.contactId]);

  it('on the routes matrix: no delivery and its own code, never the email code, whatever the senders of the instance', () => {
    for (const senders of [allSenders, new Set(['email', 'webhook'] as const), new Set(['push'] as const)]) {
      const plan = planIncident(input({ channels: [pushChannel], routes: [{ event: 'critical', channelId: PUSH }], recipients: [], stepTargets: null, senders }));
      expect(plan.deliveries).toEqual([]);
      expect(plan.problems).toEqual(['notifier.push_channel_unsupported']);
    }
  });

  it('as a target of a policy step: no delivery and its own code', () => {
    const plan = planIncident(input({ channels: [pushChannel], routes: [], recipients: [], stepTargets: [{ type: 'channel', channelId: PUSH }], senders: allSenders }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toEqual(['notifier.push_channel_unsupported']);
  });

  it('whatever its config: an odd config is not read as an email channel', () => {
    for (const config of [{}, null, undefined, 'x', { addresses: ['ops@example.test'] }, { addresses: 'x' }]) {
      const plan = planIncident(input({ channels: [{ ...pushChannel, config }], routes: [{ event: 'critical', channelId: PUSH }], recipients: [], senders: allSenders }));
      expect([config, plan.deliveries, plan.problems]).toEqual([config, [], ['notifier.push_channel_unsupported']]);
    }
  });

  it('a disabled push channel gets nothing and is not reported', () => {
    const plan = planIncident(input({ channels: [{ ...pushChannel, enabled: false }, channels[1]!], routes: [{ event: 'critical', channelId: PUSH }, { event: 'critical', channelId: HOOK }], recipients: [], senders: allSenders }));
    expect(shape(plan)).toEqual([['webhook', HOOK]]);
    expect(plan.problems).toEqual([]);
  });

  it('next to the other channels: email, webhook, telegram and the paged person (personal push) are paged exactly as without it', () => {
    const companyBot: ChannelRow = { id: TG, type: 'telegram', enabled: true, config: { chat_id: '1', bot_token: { secret: 'bot' } } };
    const pusher = person({ contacts: [...person().contacts, { id: PUSH_CONTACT, type: 'push', value: 'device', verifiedAtMs: AT - 1000 }] });
    const base = {
      channels: [channels[0]!, channels[1]!, companyBot],
      people: new Map([[USER, pusher]]),
      senders: allSenders,
    };
    const without = planIncident(input(base));
    const withPush = planIncident(
      input({
        ...base,
        channels: [...base.channels, pushChannel],
        routes: [...input().routes, { event: 'critical', channelId: PUSH }],
        stepTargets: [{ type: 'user', userId: USER }, { type: 'channel', channelId: PUSH }],
      }),
    );
    expect(shape(without)).toEqual([
      ['email', MAIL],
      ['email', MAIL],
      ['webhook', HOOK],
      ['telegram', TG],
      ['email', CONTACT],
      ['push', PUSH_CONTACT],
    ]);
    expect(withPush.deliveries).toEqual(without.deliveries);
    expect(without.problems).toEqual([]);
    expect(withPush.problems).toEqual(['notifier.push_channel_unsupported']);
  });
});

describe('planIncident with the event escalation_invalid (a broken policy copy)', () => {
  const page = (over: Partial<IncidentPlanInput> = {}): IncidentPlanInput =>
    input({
      subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' },
      event: 'escalation_invalid',
      // the company routes everything, also `escalation`, to its channels and the step names a channel: none of it may be used
      routes: [
        { event: 'escalation', channelId: MAIL },
        { event: 'escalation', channelId: HOOK },
        { event: 'critical', channelId: MAIL },
      ],
      stepTargets: [{ type: 'channel', channelId: HOOK }],
      ...over,
    });

  it('reaches the admins by their contacts only; no company channel gets it, whatever the routes of `escalation` say', () => {
    const plan = planIncident(page());
    expect(plan.deliveries).toHaveLength(1);
    expect(plan.deliveries[0]?.payload).toMatchObject({ event: 'escalation_invalid', channel: 'email', target: { type: 'contact', userId: USER, contactId: CONTACT } });
    expect(plan.deliveries.some((d) => d.payload.target.type === 'channel')).toBe(false);
    for (const d of plan.deliveries) expect(DeliverySchema.parse(d.payload)).toEqual(d.payload);
    // the control: the same routes do reach the company channels with the event `escalation`
    const control = planIncident(page({ event: 'escalation' }));
    expect(control.deliveries.some((d) => d.payload.target.type === 'channel')).toBe(true);
  });

  it('INTERIM Q-103: the personal rules apply (a rule that waits postpones the page)', () => {
    const rules = [{ severity: 'critical' as const, steps: [{ channel: 'email' as const, delayS: 300 }], quietHours: null, onlyOnShift: false }];
    const plan = planIncident(page({ people: new Map([[USER, person({ rules })]]) }));
    expect(plan.deliveries.map((d) => d.dueAtMs)).toEqual([AT + 300_000]);
  });

  it('reports no admins and pages nobody when there is no recipient', () => {
    const plan = planIncident(page({ recipients: [] }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('notifier.no_admins');
  });
});

describe('planAdminPage', () => {
  it('pages every verified contact of every admin at once', () => {
    const subject = { type: 'round_invalid' as const, checkId: INCIDENT, envId: ENV, roundAt: AT, field: 'incident.status' };
    const plan = planAdminPage({ orgId: ORG, parentId: '7', subject, event: 'round_invalid', admins: [person()], senders: new Set(['email'] as const) });
    expect(plan.deliveries).toHaveLength(1);
    expect(plan.deliveries[0]?.payload).toMatchObject({ event: 'round_invalid', channel: 'email', target: { type: 'contact', contactId: CONTACT } });
    expect(planAdminPage({ orgId: ORG, parentId: '7', subject, event: 'round_invalid', admins: [], senders: new Set(['email'] as const) }).problems).toEqual(['notifier.no_admins']);
  });
});

describe('payloads', () => {
  it('reads the payload of the incident engine and refuses anything else', () => {
    const payload = { v: 1, source: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'warning', reason: 'opened', audience: 'step0' };
    expect(readMessage('notify', payload)?.kind).toBe('incident');
    expect(readMessage('webhook', payload)).toBeNull();
    expect(readMessage('notify', { ...payload, extra: 1 })).toBeNull();
    expect(readMessage('notify', { ...payload, audience: 'everyone' })).toBeNull();
    expect(readMessage('notify', null)).toBeNull();
    expect(readMessage('status_email', payload)).toBeNull();
  });

  it('a webhook delivery lives in a row of kind webhook, an email in a row of kind notify', () => {
    const d = planIncident(input()).deliveries;
    const hook = d.find((x) => x.payload.channel === 'webhook')!.payload;
    const mail = d.find((x) => x.payload.channel === 'email')!.payload;
    expect(readMessage('webhook', hook)?.kind).toBe('delivery');
    expect(readMessage('notify', hook)).toBeNull();
    expect(readMessage('notify', mail)?.kind).toBe('delivery');
    expect(readMessage('webhook', mail)).toBeNull();
  });

  it('round_invalid payload', () => {
    const p = roundInvalidPayload({ checkId: INCIDENT, envId: ENV, roundAt: AT, field: 'x' });
    expect(readMessage('notify', p)).toEqual({ kind: 'round_invalid', payload: p });
    expect(() => roundInvalidPayload({ checkId: 'x', envId: ENV, roundAt: AT, field: 'x' })).toThrow();
  });

  it('email addresses of a channel', () => {
    expect(emailAddresses({ addresses: ['a@b.c', 7] })).toEqual({ addresses: ['a@b.c'], malformed: true });
    expect(emailAddresses(null)).toEqual({ addresses: [], malformed: true });
  });
});

describe('audience', () => {
  const incident = { planBase: 2, escalationLevel: 4 };
  const base = { v: 1 as const, source: 'incident' as const, incidentId: INCIDENT, envId: ENV, severity: 'warning' as const, reason: 'x' };
  it('maps the audience to a step and an event', () => {
    expect(stepIndexOf({ ...base, audience: 'step0' }, incident, policy)).toBe(2);
    expect(stepIndexOf({ ...base, audience: 'escalation', index: 3 }, incident, policy)).toBe(3);
    expect(stepIndexOf({ ...base, audience: 'repeat' }, incident, policy)).toBe(4);
    expect(stepIndexOf({ ...base, audience: 'recovery' }, incident, { ...policy, recoveryPeople: 'none' })).toBeNull();
    expect(eventOf('escalation', 'warning')).toBe('escalation');
    expect(eventOf('recovery', 'critical')).toBe('recovery');
    expect(eventOf('step0', 'critical')).toBe('critical');
  });
});

// ---- Telegram (T-300) ----

const CHAT = '-1001234567890';
const PERSON_CHAT = '555000111';
const TG_CONTACT = '01890000-0000-7000-8000-0000000000c3';
const SECRET_ID = '01890000-0000-7000-8000-0000000000d1';
const SHARED = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
const COMPANY = '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsawZ';
/** A channel with a bot of its own: config `bot_token: {secret}` (contracts TelegramConfig). */
const companyBot: ChannelRow = { id: TG, type: 'telegram', enabled: true, config: { chat_id: CHAT, topic_id: 7, bot_token: { secret: 'telegram-bot-token' } } };
/**
 * A channel of the shared Dozor bot (no `bot_token`) whose chat is confirmed (T-372): the form the API writes after a code of the channel
 * was posted in the chat (apps/api telegram chat-proof.ts).
 */
const sharedBot: ChannelRow = { id: TG, type: 'telegram', enabled: true, config: { chat_id: CHAT, chat_proof: { confirmed: { chat_id: CHAT, at: AT - 1000 } } } };
/** A channel of the shared bot with a chat id typed in and never confirmed (perhaps somebody else's chat). */
const unconfirmedShared: ChannelRow = { id: TG, type: 'telegram', enabled: true, config: { chat_id: CHAT } };
const telegramOnly = (channel: ChannelRow, over: Partial<IncidentPlanInput> = {}): IncidentPlanInput =>
  input({ channels: [channel], routes: [{ event: 'critical', channelId: TG }], recipients: [], stepTargets: null, senders: new Set(['telegram'] as const), ...over });
const tgRule = [{ severity: 'critical' as const, steps: [{ channel: 'telegram' as const, delayS: 0 }], quietHours: null, onlyOnShift: false }];
const tgPerson = (over: Partial<Person> = {}): Person =>
  person({ rules: tgRule, contacts: [{ id: TG_CONTACT, type: 'telegram', value: PERSON_CHAT, verifiedAtMs: AT - 1000 }], ...over });

describe('Telegram in the fan-out (Q-114 answered, T-372: the shared bot writes to confirmed chats and linked persons)', () => {
  it('the answer is `all`; with `none` the sender would get no shared token whatever TELEGRAM_BOT_TOKEN is', () => {
    expect(SHARED_BOT_INTERIM_Q114).toBe('all');
    expect(sharedBotTokenFor('none', SHARED)).toBeNull();
    expect(sharedBotTokenFor('all', SHARED)).toBe(SHARED);
    expect(sharedBotTokenFor('all', null)).toBeNull();
  });

  it('a channel with a bot of its own gets one telegram delivery, in a row of kind notify', () => {
    const plan = planIncident(telegramOnly(companyBot));
    expect(plan.problems).toEqual([]);
    expect(plan.deliveries).toHaveLength(1);
    const payload = plan.deliveries[0]?.payload;
    expect(payload).toMatchObject({ channel: 'telegram', event: 'critical', target: { type: 'channel', channelId: TG }, cancelOnAck: false });
    expect(plan.deliveries[0]?.dueAtMs).toBeNull();
    expect(payload === undefined ? null : DeliverySchema.parse(payload)).toEqual(payload);
    expect(payload === undefined ? null : kindOf(payload)).toBe('notify');
    expect(readMessage('notify', payload)?.kind).toBe('delivery');
    expect(readMessage('webhook', payload)).toBeNull();
  });

  it('a confirmed chat of the shared bot is paged; with `none` it is left out and reported (a code, never the chat)', () => {
    const plan = planIncident(telegramOnly(sharedBot));
    expect(plan.problems).toEqual([]);
    expect(plan.deliveries.map((d) => [d.payload.channel, d.payload.target])).toEqual([['telegram', { type: 'channel', channelId: TG }]]);
    // the answer is the default
    expect(planIncident(telegramOnly(sharedBot, { sharedBot: 'all' }))).toEqual(plan);
    const off = planIncident(telegramOnly(sharedBot, { sharedBot: 'none' }));
    expect(off.deliveries).toEqual([]);
    expect(off.problems).toEqual(['notifier.telegram_shared_bot_channel']);
    expect(JSON.stringify(off.problems)).not.toContain(CHAT);
  });

  it('T-372: a chat of the shared bot that is not confirmed is left out and reported (a code, never the chat)', () => {
    const configs: unknown[] = [
      // typed in, never confirmed; `bot_token: null` is the shared bot too
      { chat_id: CHAT },
      { chat_id: CHAT, bot_token: null },
      // confirmed for another chat (the chat id was moved), only a pending code, a proof of another form
      { chat_id: CHAT, chat_proof: { confirmed: { chat_id: '-1009999999999', at: AT } } },
      { chat_id: CHAT, chat_proof: { pending: { hash: 'a'.repeat(64), expires_at: AT + 600_000, attempts: 0 } } },
      { chat_id: CHAT, chat_proof: { confirmed: { chat_id: Number(CHAT), at: AT } } },
      { chat_id: CHAT, chat_proof: 'confirmed' },
    ];
    for (const config of configs) {
      const plan = planIncident(telegramOnly({ ...unconfirmedShared, config }));
      expect([config, plan.deliveries, plan.problems]).toEqual([config, [], ['notifier.telegram_chat_unconfirmed']]);
      expect(JSON.stringify(plan.problems)).not.toContain(CHAT);
    }
    // a company bot needs no proof
    expect(planIncident(telegramOnly(companyBot)).problems).toEqual([]);
  });

  it('a malformed telegram config is reported and gets nothing, whatever the bot', () => {
    const configs: unknown[] = [
      null,
      'x',
      [],
      {},
      { chat_id: 12345 },
      { chat_id: '' },
      { chat_id: 'not a chat' },
      { chat_id: CHAT, topic_id: 0 },
      { chat_id: CHAT, topic_id: 1.5 },
      { chat_id: CHAT, topic_id: '7' },
      { chat_id: CHAT, topic_id: 2_147_483_648 },
      { chat_id: CHAT, bot_token: 'a-token-in-clear' },
      { chat_id: CHAT, bot_token: { secret: '' } },
      { chat_id: CHAT, bot_token: { secret: 'x'.repeat(201) } },
      { chat_id: CHAT, bot_token: { name: 'telegram-bot-token' } },
    ];
    for (const config of configs) {
      for (const use of ['none', 'all'] as const satisfies readonly SharedBotUse[]) {
        const plan = planIncident(telegramOnly({ ...companyBot, config }, { sharedBot: use }));
        expect([config, use, plan.deliveries.length, plan.problems]).toEqual([config, use, 0, ['notifier.telegram_channel_malformed']]);
      }
    }
    // the bounds themselves pass
    for (const config of [
      { chat_id: CHAT, topic_id: 1, bot_token: { secret: 'b' } },
      { chat_id: '@ops_channel', topic_id: 2_147_483_647, bot_token: { secret: 'x'.repeat(200) } },
    ]) {
      expect(planIncident(telegramOnly({ ...companyBot, config })).deliveries).toHaveLength(1);
    }
  });

  it('a disabled telegram channel gets nothing; an instance list without telegram reports it unsupported', () => {
    expect(planIncident(telegramOnly({ ...companyBot, enabled: false })).deliveries).toEqual([]);
    const plan = planIncident(telegramOnly(companyBot, { senders: new Set(['email'] as const) }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('notifier.channel_unsupported.telegram');
  });

  it('the company bot channel next to email and webhook: one delivery each, distinct keys', () => {
    const plan = planIncident(input({ channels: [channels[0]!, channels[1]!, companyBot], senders: new Set(['email', 'webhook', 'telegram'] as const) }));
    expect(plan.deliveries.map((d) => d.payload.channel)).toEqual(['email', 'email', 'webhook', 'telegram', 'email']);
    expect(new Set(plan.deliveries.map((d) => d.payload.key)).size).toBe(5);
    expect(plan.problems).not.toContain('notifier.channel_unsupported.telegram');
  });

  it('a personal telegram step (always the shared bot) is a contact delivery; with `none` it is skipped and reported', () => {
    const over = { routes: [], people: new Map([[USER, tgPerson()]]), senders: new Set(['telegram', 'email'] as const) };
    const plan = planIncident(input(over));
    expect(plan.problems).toEqual([]);
    expect(plan.deliveries.map((d) => [d.payload.channel, d.payload.target])).toEqual([['telegram', { type: 'contact', userId: USER, contactId: TG_CONTACT }]]);
    const off = planIncident(input({ ...over, sharedBot: 'none' }));
    expect(off.deliveries).toEqual([]);
    expect(off.problems).toEqual(['notifier.telegram_shared_bot_contact']);
    expect(JSON.stringify(off.problems)).not.toContain(PERSON_CHAT);
    // a person without a rule (all verified contacts): both contacts go; with `none` the email one still goes, the telegram one is reported
    const both = person({ contacts: [...person().contacts, { id: TG_CONTACT, type: 'telegram', value: PERSON_CHAT, verifiedAtMs: AT - 1000 }] });
    const mixedOver = { routes: [], people: new Map([[USER, both]]), senders: new Set(['telegram', 'email'] as const) };
    expect(planIncident(input(mixedOver)).deliveries.map((d) => d.payload.channel).sort()).toEqual(['email', 'telegram']);
    const mixed = planIncident(input({ ...mixedOver, sharedBot: 'none' }));
    expect(mixed.deliveries.map((d) => d.payload.channel)).toEqual(['email']);
    expect(mixed.problems).toContain('notifier.telegram_shared_bot_contact');
  });

  it('the page of the admins reaches a telegram contact the same way; with `none` it is skipped', () => {
    const subject = { type: 'round_invalid' as const, checkId: INCIDENT, envId: ENV, roundAt: AT, field: 'incident.status' };
    const page = { orgId: ORG, parentId: '7', subject, event: 'round_invalid' as const, admins: [tgPerson()], senders: new Set(['telegram'] as const) };
    expect(planAdminPage(page).deliveries.map((d) => d.payload.target)).toEqual([{ type: 'contact', userId: USER, contactId: TG_CONTACT }]);
    const off = planAdminPage({ ...page, sharedBot: 'none' });
    expect(off.deliveries).toEqual([]);
    expect(off.problems).toEqual(['notifier.telegram_shared_bot_contact']);
  });
});

describe('a planned telegram delivery through the TelegramSender (fake database, fake Telegram)', () => {
  /** The sender as worker.ts builds it: the shared token only when `use` allows the shared bot. */
  function setup(stored: ChannelRow, use: SharedBotUse = SHARED_BOT_INTERIM_Q114) {
    const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
    const envelope = encrypt(keyring, { purpose: 'secret-value', orgId: ORG, secretId: SECRET_ID, environmentId: null }, new Secret(COMPANY));
    const { query } = fakeQuery(
      () => AT,
      (sql) => {
        if (sql.includes('FROM notification_channels')) return [{ id: stored.id, type: stored.type, enabled: stored.enabled, config: stored.config }];
        if (sql.includes('FROM secrets')) return [{ secret_id: SECRET_ID, env_id: null, value_enc: envelope }];
        if (sql.includes('SELECT timezone FROM orgs')) return [{ timezone: 'Europe/Moscow' }];
        if (sql.includes('FROM incidents i'))
          return [
            {
              id: INCIDENT,
              number: 12,
              title: 'API down',
              status: 'triggered',
              severity: 'critical',
              env_id: ENV,
              env_name: 'Prod',
              service_name: 'API',
              started_at: new Date(AT),
              escalation_policy_snapshot: {},
              escalation_plan_base: 0,
              escalation_level: 0,
            },
          ];
        return undefined;
      },
    );
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetch: TelegramFetch = (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }));
    };
    const marks: string[] = [];
    const store: ChatProblemStore = {
      mark: (_q, _org, channelId, problem) => Promise.resolve(void marks.push(`mark:${channelId}:${problem}`)),
      clear: (_q, _org, channelId) => Promise.resolve(void marks.push(`clear:${channelId}`)),
    };
    const logger = memoryLogger();
    const sender = new TelegramSender({
      app: fakeTenant(query),
      logger,
      keyring,
      fetch,
      chatProblems: store,
      settings: { sharedBotToken: sharedBotTokenFor(use, SHARED), openUrlBase: 'https://app.dozor.example' },
    });
    return { sender, calls, marks, logger };
  }

  /** The row the relay hands over: the payload read back through readMessage, as the consumer does. */
  function taken(payload: Delivery): TakenRow {
    const message = readMessage(kindOf(payload), payload);
    if (message === null) throw new Error('the planned payload is not readable');
    return { orgId: ORG, id: '91', kind: kindOf(payload), message, attempts: 0, maxAttempts: 5, createdAtMs: AT, dueAtMs: null, nowMs: AT };
  }
  const signal = new AbortController().signal;
  const planned = (channel: ChannelRow, use: SharedBotUse = SHARED_BOT_INTERIM_Q114): Delivery => {
    const payload = planIncident(telegramOnly(channel, { sharedBot: use })).deliveries[0]?.payload;
    if (payload === undefined) throw new Error('nothing planned');
    return payload;
  };

  it('a step to a company bot channel is sent by that bot to the chat and topic of the channel; the banner is cleared', async () => {
    const t = setup(companyBot);
    expect(await t.sender.handle(taken(planned(companyBot)), signal)).toEqual({ kind: 'sent' });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toBe(`https://api.telegram.org/bot${COMPANY}/sendMessage`);
    expect(t.calls[0]?.body).toMatchObject({ chat_id: CHAT, message_thread_id: 7, parse_mode: 'HTML' });
    expect(String(t.calls[0]?.body['text'])).toContain('API down');
    expect(t.marks).toEqual([`clear:${TG}`]);
  });

  it('with `none`, a channel that lost its own bot after the fan-out is never written by the shared bot: failed, nothing sent or logged of the chat', async () => {
    const t = setup(sharedBot, 'none');
    expect(await t.sender.handle(taken(planned(companyBot)), signal)).toEqual({ kind: 'failed', reason: 'telegram.no_shared_bot' });
    expect(t.calls).toEqual([]);
    expect(t.logger.events()).toEqual(['notifier.telegram_unusable']);
    const logged = JSON.stringify(t.logger.lines);
    for (const secret of [CHAT, SHARED, COMPANY, 'API down']) expect(logged).not.toContain(secret);
  });

  it('with the answer (`all`) a confirmed shared-bot channel is planned and sent by the shared bot', async () => {
    const t = setup(sharedBot);
    expect(await t.sender.handle(taken(planned(sharedBot)), signal)).toEqual({ kind: 'sent' });
    expect(t.calls[0]?.url).toBe(`https://api.telegram.org/bot${SHARED}/sendMessage`);
    expect(t.calls[0]?.body).toMatchObject({ chat_id: CHAT });
  });

  it('T-372: a chat moved to an unconfirmed one after the fan-out is refused at send: failed, nothing sent, nothing of the chat logged', async () => {
    const t = setup(unconfirmedShared);
    expect(await t.sender.handle(taken(planned(sharedBot)), signal)).toEqual({ kind: 'failed', reason: 'telegram.chat_unconfirmed' });
    expect(t.calls).toEqual([]);
    expect(t.marks).toEqual([]);
    expect(JSON.stringify(t.logger.lines)).not.toContain(CHAT);
  });
});

// ---- T-416: the personal M5 Recovery switch ----

describe('the recovery switch of a paged person (T-416)', () => {
  const OTHER = '01890000-0000-7000-8000-0000000000b2';
  const OTHER_CONTACT = '01890000-0000-7000-8000-0000000000c2';
  const recovery = (over: Partial<IncidentPlanInput> = {}): IncidentPlanInput =>
    input({
      subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'resolved', audience: 'recovery' },
      event: 'recovery',
      routes: [
        { event: 'recovery', channelId: MAIL },
        { event: 'recovery', channelId: HOOK },
      ],
      ...over,
    });
  const who = (plan: { deliveries: readonly { payload: Delivery }[] }): string[] =>
    plan.deliveries.map((d) => (d.payload.target.type === 'contact' ? `contact:${d.payload.target.userId}` : `channel:${d.payload.target.channelId}`));
  const COMPANY = [`channel:${MAIL}`, `channel:${MAIL}`, `channel:${HOOK}`];
  const people = (...list: Person[]): ReadonlyMap<string, Person> => new Map(list.map((p) => [p.userId, p]));

  it('hearsRecovery: the own choice of the person rules; without one (null, absent) the policy decides', () => {
    for (const withoutChoice of ['deliver', 'skip'] as const) {
      expect(hearsRecovery({ recovery: true }, withoutChoice)).toBe(true);
      expect(hearsRecovery({ recovery: false }, withoutChoice)).toBe(false);
      expect(hearsRecovery({ recovery: null }, withoutChoice)).toBe(withoutChoice === 'deliver');
      expect(hearsRecovery({}, withoutChoice)).toBe(withoutChoice === 'deliver');
    }
  });

  it('INTERIM: a member who never chose hears of a recovery (the behaviour before the switch), in the policy the worker passes too', () => {
    expect(RECOVERY_WITHOUT_CHOICE_INTERIM).toBe('deliver');
    expect(INTERIM_NOTIFIER_POLICY.recoveryWithoutChoice).toBe('deliver');
  });

  it('switched off: no delivery to the contacts of the person, reported; the company channels of the recovery routes are paged as before', () => {
    const off = planIncident(recovery({ people: people(person({ recovery: false })) }));
    expect(who(off)).toEqual(COMPANY);
    expect(off.problems).toContain('notifier.person_recovery_off');
    // control: switched on, the same message also reaches the person
    const on = planIncident(recovery({ people: people(person({ recovery: true })) }));
    expect(who(on)).toEqual([...COMPANY, `contact:${USER}`]);
    expect(on.problems).not.toContain('notifier.person_recovery_off');
  });

  it('only the person who switched it off is left out; the other paged people hear of the recovery', () => {
    const other = person({ userId: OTHER, contacts: [{ id: OTHER_CONTACT, type: 'email', value: 'other@example.test', verifiedAtMs: AT - 1000 }] });
    const plan = planIncident(
      recovery({ recipients: [user, { ...user, userId: OTHER }], people: people(person({ recovery: false }), other), stepTargets: [{ type: 'user', userId: USER }, { type: 'user', userId: OTHER }] }),
    );
    expect(who(plan)).toEqual([...COMPANY, `contact:${OTHER}`]);
  });

  it('never chose: `deliver` pages the person, `skip` leaves them out (reported); a person who chose is not touched by the policy', () => {
    for (const choice of [null, undefined] as const) {
      const never = choice === null ? person({ recovery: null }) : { userId: USER, timeZone: 'Europe/Berlin', rules: [], contacts: person().contacts };
      expect(who(planIncident(recovery({ people: people(never) })))).toEqual([...COMPANY, `contact:${USER}`]);
      const skipped = planIncident(recovery({ people: people(never), policy: { ...policy, recoveryWithoutChoice: 'skip' } }));
      expect(who(skipped)).toEqual(COMPANY);
      expect(skipped.problems).toContain('notifier.person_recovery_off');
    }
    const chose = planIncident(recovery({ people: people(person({ recovery: true })), policy: { ...policy, recoveryWithoutChoice: 'skip' } }));
    expect(who(chose)).toEqual([...COMPANY, `contact:${USER}`]);
  });

  it('a policy without the answer uses the interim one (deliver)', () => {
    const older: NotifierPolicy = { routing: policy.routing, shiftAndQuiet: policy.shiftAndQuiet, withoutRule: policy.withoutRule, recoveryPeople: policy.recoveryPeople };
    expect(older).not.toHaveProperty('recoveryWithoutChoice');
    expect(who(planIncident(recovery({ people: people(person({ recovery: null })), policy: older })))).toEqual([...COMPANY, `contact:${USER}`]);
    expect(who(planIncident(recovery({ people: people(person({ recovery: false })), policy: older })))).toEqual(COMPANY);
  });

  it('only a recovery reads the switch: every other message of the incident reaches a person who switched it off', () => {
    for (const event of ['critical', 'warning', 'escalation'] as const) {
      const routes = [{ event, channelId: MAIL }];
      const plan = planIncident(input({ event, routes, people: people(person({ recovery: false })) }));
      expect(who(plan)).toContain(`contact:${USER}`);
      expect(plan.problems).not.toContain('notifier.person_recovery_off');
    }
  });

  it('no recovery route and the only person switched off: nothing is delivered, and it is reported', () => {
    const plan = planIncident(recovery({ routes: [], people: people(person({ recovery: false })) }));
    expect(plan.deliveries).toEqual([]);
    expect(plan.problems).toContain('notifier.person_recovery_off');
  });
});
