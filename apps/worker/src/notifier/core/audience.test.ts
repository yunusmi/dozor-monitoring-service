import type { Recipient } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { type ChannelRow, emailAddresses, type IncidentPlanInput, type NotifierPolicy, type Person, planAdminPage, planIncident } from './audience.ts';
import { eventOf, stepIndexOf } from './fanout.ts';
import { DeliverySchema, readMessage, roundInvalidPayload } from './payload.ts';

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
