// The admins audience of the fan-out (reason escalation_invalid, written by the escalation timer): the targets are the admins of the
// environment, never the plan of the incident.
import { MAX_ADMINS } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { ADMINS_PAGE_INTERIM_Q103, type AdminsPagePolicy, type NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeSavepointTenant, memoryLogger } from './fakes.test-support.ts';
import type { AutoUpdateParams } from '../status/params.ts';
import { eventOf, FanoutHandler, SNOOZE_INTERIM, snoozeMutes, type SnoozePolicy, stepIndexOf } from './fanout.ts';
import { incidentNotifyPayload } from './payload.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const ADMIN_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const ADMIN_B = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const ENGINEER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a3';
const CONTACT_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const CONTACT_ENGINEER = '0190a1b2-c3d4-7e5f-8a9b-0000000000c3';
const NOW = Date.UTC(2026, 0, 5, 12);

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: 'deliver',
};

/** A valid copy of the policy whose step 0 names the engineer, who is not an admin: a page that followed the plan would reach him. */
const snapshot = {
  policyId: 'p-1',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [{ delayMin: 0, targets: [{ type: 'user', userId: ENGINEER }] }],
};

const members = [
  { id: ADMIN_A, timezone: 'UTC' },
  { id: ADMIN_B, timezone: 'UTC' },
  { id: ENGINEER, timezone: 'UTC' },
];
const contacts = [
  // ADMIN_A has a verified email, ADMIN_B has only an unverified one, the engineer has a verified one
  { user_id: ADMIN_A, id: CONTACT_A, type: 'email', value: 'a@example.test', verified_at: new Date(NOW - 1000) },
  { user_id: ADMIN_B, id: '0190a1b2-c3d4-7e5f-8a9b-0000000000c2', type: 'email', value: 'b@example.test', verified_at: null },
  { user_id: ENGINEER, id: CONTACT_ENGINEER, type: 'email', value: 'e@example.test', verified_at: new Date(NOW - 1000) },
];

/** Like the SQL of load.ts: only the people asked for ($2 / $1 of the statement) are returned. */
const answer: Answer = (sql, values) => {
  if (sql.includes('FROM incidents i')) {
    return [
      {
        id: INCIDENT,
        number: 7,
        title: 'gateway',
        status: 'triggered',
        severity: 'critical',
        env_id: ENV,
        env_name: 'prod',
        service_name: 'api',
        started_at: new Date(NOW - 60_000),
        escalation_policy_snapshot: snapshot,
        escalation_plan_base: 0,
        escalation_level: 0,
      },
    ];
  }
  const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
  // the members among the ids asked (load.ts membersAmong), else the admins of the environment (loadAdmins)
  if (sql.includes('FROM memberships') && sql.includes('user_id = ANY')) return members.filter((m) => asked(values[1]).includes(m.id)).map((m) => ({ user_id: m.id }));
  if (sql.includes('FROM memberships')) return [{ user_id: ADMIN_A }, { user_id: ADMIN_B }];
  if (sql.includes('FROM users u')) return members.filter((m) => asked(values[1]).includes(m.id));
  if (sql.includes('FROM user_contacts')) return contacts.filter((c) => asked(values[0]).includes(c.user_id));
  return undefined;
};

function row(audience: 'admins' | 'escalation'): TakenRow {
  return {
    orgId: ORG,
    id: '10',
    kind: 'notify',
    message: {
      kind: 'incident',
      payload: incidentNotifyPayload({ incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'escalation_invalid', audience }),
    },
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    dueAtMs: null,
    nowMs: NOW,
  };
}

async function fanout(audience: 'admins' | 'escalation') {
  const { query, statements } = fakeQuery(() => NOW, answer);
  const logger = memoryLogger();
  const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger, policy, senders: new Set(['email']) });
  const outcome = await handler.handle(row(audience));
  const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
  const inserted = statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[2])) as Record<string, unknown>);
  return { outcome, problems, inserted };
}

describe('admins audience', () => {
  it('eventOf is escalation and stepIndexOf is null, whatever level the incident is at', () => {
    expect(eventOf('admins', 'warning')).toBe('escalation_invalid');
    const payload = incidentNotifyPayload({ incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' });
    expect(stepIndexOf(payload, { planBase: 0, escalationLevel: 2 }, policy)).toBeNull();
  });

  it('control: the same incident with the audience escalation follows the plan and pages the engineer', async () => {
    const { inserted } = await fanout('escalation');
    expect(inserted).toEqual([expect.objectContaining({ event: 'escalation', target: { type: 'contact', userId: ENGINEER, contactId: CONTACT_ENGINEER } })]);
  });

  it('reads at most core MAX_ADMINS (the cap of the escalation resolver, T-051) admins of the environment, owners first', async () => {
    const { query, statements } = fakeQuery(() => NOW, answer);
    const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']) });
    await handler.handle(row('admins'));
    const read = statements.find((s) => s.sql.includes('FROM memberships'));
    expect(read?.sql).toMatch(/ORDER BY role = 'owner' DESC, user_id LIMIT \$3/);
    expect(read?.values).toEqual([ORG, ENV, MAX_ADMINS]);
  });

  it('INTERIM Q-103 parameters: the default is personal rules and the severity of the incident; the other answers are one value each', async () => {
    const run = async (adminsPage?: AdminsPagePolicy) => {
      const { query, statements } = fakeQuery(() => NOW, answer);
      const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']), ...(adminsPage === undefined ? {} : { adminsPage }) });
      const warning = row('admins');
      if (warning.message.kind !== 'incident') throw new Error('expected an incident row');
      await handler.handle({ ...warning, message: { kind: 'incident', payload: { ...warning.message.payload, severity: 'warning' } } });
      return statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[2])) as { subject: { severity: string }; event: string });
    };
    expect(ADMINS_PAGE_INTERIM_Q103).toEqual({ adminsPageRules: 'personal_rules', adminsPageSeverity: 'incident' });
    expect((await run()).map((d) => [d.event, d.subject.severity])).toEqual([['escalation_invalid', 'warning']]);
    expect((await run({ adminsPageRules: 'personal_rules', adminsPageSeverity: 'critical' })).map((d) => d.subject.severity)).toEqual(['critical']);
    expect((await run({ adminsPageRules: 'whatever_their_rules', adminsPageSeverity: 'incident' })).map((d) => [d.event, d.subject.severity])).toEqual([
      ['escalation_invalid', 'warning'],
    ]);
  });

  it('pages the admins of the environment and not the person of the plan, reports escalation_invalid and an admin without a verified contact', async () => {
    const { outcome, problems, inserted } = await fanout('admins');
    expect(outcome).toEqual({ kind: 'sent' });
    expect(problems).toEqual(expect.arrayContaining(['notifier.escalation_invalid', 'notifier.person_without_contact']));
    // one mail, to the admin with the verified contact, with its own event (escalation_invalid); the engineer of the plan gets nothing
    expect(inserted).toEqual([
      expect.objectContaining({ source: 'delivery', channel: 'email', event: 'escalation_invalid', target: { type: 'contact', userId: ADMIN_A, contactId: CONTACT_A } }),
    ]);
  });
});

// ---- T-268: a snooze mutes the repeats to the person who snoozed (BUSINESS_LOGIC 4); the escalation goes on ----

describe('snooze', () => {
  type Audience = 'step0' | 'repeat' | 'escalation' | 'incident' | 'recovery';
  const snoozedAnswer =
    (snoozed: readonly string[]): Answer =>
    (sql, values) => {
      if (sql.includes('FROM incident_snoozes')) return snoozed.map((user_id) => ({ user_id }));
      return answer(sql, values);
    };
  type Severity = 'warning' | 'critical';
  async function run(audience: Audience, snoozed: readonly string[], options: { snooze?: SnoozePolicy; severity?: Severity } = {}) {
    const { query, statements } = fakeQuery(() => NOW, snoozedAnswer(snoozed));
    const logger = memoryLogger();
    const { severity = 'warning', ...rest } = options;
    const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger, policy, senders: new Set(['email']), statusAuto: null, ...rest });
    const taken = row('escalation');
    if (taken.message.kind !== 'incident') throw new Error('expected an incident row');
    const outcome = await handler.handle({ ...taken, message: { kind: 'incident', payload: { ...taken.message.payload, severity, reason: audience, audience } } });
    const inserted = statements
      .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
      .map((s) => JSON.parse(String(s.values[2])) as { target: { userId?: string }; subject: { severity: string } });
    const read = statements.filter((s) => s.sql.includes('FROM incident_snoozes'));
    const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
    return { outcome, users: inserted.map((d) => d.target.userId), severities: inserted.map((d) => d.subject.severity), read, problems };
  }

  it('INTERIM: repeats and escalation steps are muted; the first notice, a severity raise and the recovery are not; Q-40: warning only', () => {
    expect(SNOOZE_INTERIM.mutes).toEqual(['repeat', 'escalation']);
    expect(SNOOZE_INTERIM.severities).toEqual(['warning']);
    expect(Object.isFrozen(SNOOZE_INTERIM) && Object.isFrozen(SNOOZE_INTERIM.mutes) && Object.isFrozen(SNOOZE_INTERIM.severities)).toBe(true);
  });

  it('snoozeMutes: both the audience and the severity must be muted ones', () => {
    for (const audience of ['step0', 'repeat', 'escalation', 'incident', 'recovery', 'admins'] as const) {
      expect(snoozeMutes(SNOOZE_INTERIM, audience, 'critical')).toBe(false);
      expect(snoozeMutes(SNOOZE_INTERIM, audience, 'warning')).toBe(audience === 'repeat' || audience === 'escalation');
    }
  });

  it('a warning repeat and escalation step skip the snoozed person (reported); others are paged; the snooze is read on the database clock', async () => {
    for (const audience of ['repeat', 'escalation'] as const) {
      const muted = await run(audience, [ENGINEER]);
      expect(muted.outcome).toEqual({ kind: 'sent' });
      expect(muted.users).toEqual([]);
      expect(muted.problems).toEqual(expect.arrayContaining(['notifier.person_snoozed']));
      expect(muted.read).toHaveLength(1);
      expect(muted.read[0]?.sql).toMatch(/until > now\(\)/);
      expect(muted.read[0]?.values).toEqual([ORG, INCIDENT]);
      // control: nobody snoozed, or somebody else snoozed -> the engineer is paged
      expect((await run(audience, [])).users).toEqual([ENGINEER]);
      expect((await run(audience, [ADMIN_A])).users).toEqual([ENGINEER]);
    }
  });

  it('T-385 (Q-40): a critical repeat and escalation step reach the snoozed person; the snoozes are not even read', async () => {
    for (const audience of ['repeat', 'escalation'] as const) {
      const sent = await run(audience, [ENGINEER], { severity: 'critical' });
      expect(sent.outcome).toEqual({ kind: 'sent' });
      expect(sent.users).toEqual([ENGINEER]);
      expect(sent.severities).toEqual(['critical']);
      expect(sent.read).toHaveLength(0);
      expect(sent.problems ?? []).not.toContain('notifier.person_snoozed');
    }
  });

  it('the audiences a snooze does not mute never read the snoozes and page the person, whatever the severity', async () => {
    for (const severity of ['warning', 'critical'] as const) {
      for (const audience of ['step0', 'incident', 'recovery'] as const) {
        const sent = await run(audience, [ENGINEER], { severity });
        expect(sent.read).toHaveLength(0);
        expect(sent.users).toEqual([ENGINEER]);
      }
    }
  });

  it('the policy is one parameter: muting nothing pages a snoozed person; muting critical too silences a critical repeat', async () => {
    expect((await run('repeat', [ENGINEER], { snooze: { mutes: [], severities: ['warning', 'critical'] } })).users).toEqual([ENGINEER]);
    expect((await run('repeat', [ENGINEER], { snooze: { mutes: ['repeat'], severities: [] } })).users).toEqual([ENGINEER]);
    expect((await run('recovery', [ENGINEER], { snooze: { mutes: ['recovery'], severities: ['warning'] } })).users).toEqual([]);
    expect((await run('repeat', [ENGINEER], { severity: 'critical', snooze: { mutes: ['repeat'], severities: ['warning', 'critical'] } })).users).toEqual([]);
  });
});

// ---- T-416: the personal M5 Recovery switch, read with the people (user_notification_settings) ----

describe('recovery switch (T-416)', () => {
  const HOOK = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
  const switched =
    (value: unknown): Answer =>
    (sql, values) => {
      if (sql.includes('FROM users u')) return members.filter((m) => (Array.isArray(values[1]) ? values[1] : []).includes(m.id)).map((m) => ({ ...m, notify_recovery: m.id === ENGINEER ? value : null }));
      if (sql.includes('FROM notification_channels')) return [{ id: HOOK, type: 'webhook', enabled: true, config: { url: 'https://hooks.example.test/x' } }];
      if (sql.includes('FROM routes')) return [{ event: 'recovery', channel_id: HOOK }];
      return answer(sql, values);
    };
  async function run(audience: 'recovery' | 'repeat', value: unknown, notifierPolicy: NotifierPolicy = policy) {
    const { query, statements } = fakeQuery(() => NOW, switched(value));
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger, policy: notifierPolicy, senders: new Set(['email', 'webhook']), statusAuto: null });
    const taken = row('escalation');
    if (taken.message.kind !== 'incident') throw new Error('expected an incident row');
    await handler.handle({ ...taken, message: { kind: 'incident', payload: { ...taken.message.payload, severity: 'warning', reason: audience, audience } } });
    const inserted = statements
      .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
      .map((s) => JSON.parse(String(s.values[2])) as { target: { type: string; userId?: string; channelId?: string } });
    const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
    const people = statements.find((s) => s.sql.includes('FROM users u'));
    return { to: inserted.map((d) => d.target.userId ?? d.target.channelId), problems, people };
  }

  it('the switch is read in the statement of the people, from the row of the membership in this company (no row: never chose)', async () => {
    const { people } = await run('recovery', null);
    expect(people?.sql).toMatch(/LEFT JOIN user_notification_settings s ON s\.org_id = m\.org_id AND s\.user_id = m\.user_id/);
    expect(people?.values[0]).toBe(ORG);
  });

  it('switched off: the recovery reaches the company webhook of the recovery routes, not the person; reported', async () => {
    const off = await run('recovery', false);
    expect(off.to).toEqual([HOOK]);
    expect(off.problems).toEqual(expect.arrayContaining(['notifier.person_recovery_off']));
    expect((await run('recovery', true)).to).toEqual([HOOK, ENGINEER]);
  });

  it('never chose: the policy decides (interim deliver); a value that is no boolean is never chose, not off', async () => {
    expect((await run('recovery', null)).to).toEqual([HOOK, ENGINEER]);
    expect((await run('recovery', 'false')).to).toEqual([HOOK, ENGINEER]);
    expect((await run('recovery', null, { ...policy, recoveryWithoutChoice: 'skip' })).to).toEqual([HOOK]);
    expect((await run('recovery', true, { ...policy, recoveryWithoutChoice: 'skip' })).to).toEqual([HOOK, ENGINEER]);
  });

  it('a repeat of the incident reaches the person who switched recovery off', async () => {
    const repeat = await run('repeat', false);
    expect(repeat.to).toContain(ENGINEER);
    expect(repeat.problems ?? []).not.toContain('notifier.person_recovery_off');
  });
});

describe('automatic status page update (T-268)', () => {
  const opening = (over: Partial<{ severity: 'warning' | 'critical'; reason: string; audience: 'step0' | 'repeat' }> = {}) => {
    const taken = row('escalation');
    if (taken.message.kind !== 'incident') throw new Error('expected an incident row');
    return { ...taken, message: { kind: 'incident' as const, payload: { ...taken.message.payload, reason: 'opened', audience: 'step0' as const, ...over } } };
  };
  async function run(taken: TakenRow, statusAuto?: AutoUpdateParams | null) {
    const { query, statements } = fakeQuery(() => NOW, answer);
    const tenant = fakeSavepointTenant(query);
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: tenant, logger, policy, senders: new Set(['email']), ...(statusAuto === undefined ? {} : { statusAuto }) });
    const outcome = await handler.handle(taken);
    return { outcome, scopes: tenant.orgs.length, events: logger.events(), statements };
  }

  it('the opening of a Critical incident runs it in a transaction of its own, after the people were paged', async () => {
    const { outcome, scopes, events, statements } = await run(opening());
    expect(outcome).toEqual({ kind: 'sent' });
    expect(scopes).toBe(2);
    const firstChild = statements.findIndex((s) => s.sql.startsWith('INSERT INTO outbox'));
    const auto = statements.findIndex((s) => s.sql.includes('e.archived_at'));
    expect(firstChild).toBeGreaterThanOrEqual(0);
    expect(auto).toBeGreaterThan(firstChild);
    // the incident of the fake has no root service: nothing to publish, reported
    expect(events).toContain('notifier.status_auto_skipped');
  });

  it('a warning, another reason, another audience or the parameter null never touch the status pages', async () => {
    for (const taken of [opening({ severity: 'warning' }), opening({ reason: 'first_notice' }), opening({ audience: 'repeat', reason: 'repeat' })]) {
      expect((await run(taken)).scopes).toBe(1);
    }
    expect((await run(opening(), null)).scopes).toBe(1);
  });

  it('a failing status page step throws after the people were paged (retry: the children are written once by key)', async () => {
    const fakeWithService = fakeQuery(() => NOW, (sql, values) => {
      if (sql.includes('e.archived_at')) return [{ status: 'triggered', root_service_id: ENV, env_name: 'Production', env_key: 'production', archived_at: null }];
      if (sql.includes('FROM status_pages')) throw new Error('database down');
      return answer(sql, values);
    });
    const handler = new FanoutHandler({ app: fakeSavepointTenant(fakeWithService.query), logger: memoryLogger(), policy, senders: new Set(['email']) });
    await expect(handler.handle(opening())).rejects.toThrow('database down');
    expect(fakeWithService.statements.some((s) => s.sql.startsWith('INSERT INTO outbox'))).toBe(true);
  });
});

// ---- T-335: a layer member who left the company is on vacation and the next member covers (Q-40), as in the escalation, the timeline
// and GET /me/shift: the cover is the one paged through the schedule and the one on shift for only_on_shift; the one who left gets nothing.

describe('members who left (T-335)', () => {
  const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
  const GONE = '0190a1b2-c3d4-7e5f-8a9b-0000000000b1'; // first in the rotation: on call at NOW while a member
  const COVER = '0190a1b2-c3d4-7e5f-8a9b-0000000000b2'; // next in the rotation: covers while GONE is away
  const CONTACT_GONE = '0190a1b2-c3d4-7e5f-8a9b-0000000000c7';
  const CONTACT_COVER = '0190a1b2-c3d4-7e5f-8a9b-0000000000c8';
  const scheduleTarget = { type: 'schedule', scheduleId: SCHEDULE, layer: 'primary' };

  interface World {
    readonly targets: readonly unknown[];
    /** GONE is still a member (the control). */
    readonly goneIsMember?: boolean;
    readonly admins?: readonly string[];
    readonly samePerson?: unknown;
    /** The admins have no personal rule (every verified contact at once); otherwise everybody has an only-on-shift rule. */
    readonly adminsWithoutRule?: boolean;
  }

  function world(w: World): Answer {
    const memberIds = [ADMIN_A, ADMIN_B, ENGINEER, COVER, ...(w.goneIsMember === true ? [GONE] : [])];
    const rule = (user_id: string) => ({ user_id, severity: 'warning', steps: [{ channel: 'email', delay_s: 0 }], quiet_hours: null, only_on_shift: true });
    const personContacts = [
      ...contacts,
      { user_id: GONE, id: CONTACT_GONE, type: 'email', value: 'g@example.test', verified_at: new Date(NOW - 1000) },
      { user_id: COVER, id: CONTACT_COVER, type: 'email', value: 'c@example.test', verified_at: new Date(NOW - 1000) },
    ];
    const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
    return (sql, values) => {
      if (sql.includes('FROM incidents i')) {
        const [incident] = answer(sql, values) ?? [];
        return [{ ...incident, severity: 'warning', escalation_policy_snapshot: { ...snapshot, levels: [{ delayMin: 0, targets: w.targets }] } }];
      }
      if (sql.includes('FROM schedules')) {
        return [{ id: SCHEDULE, timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00:00', anchor_date: '2026-01-05', same_person_both_layers: 'samePerson' in w ? w.samePerson : true }];
      }
      if (sql.includes('FROM schedule_layers')) return [{ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: [GONE, COVER], offset_days: 0, restrictions: null }];
      if (sql.includes('FROM memberships') && sql.includes('user_id = ANY')) return memberIds.filter((id) => asked(values[1]).includes(id)).map((user_id) => ({ user_id }));
      if (sql.includes('FROM memberships')) return (w.admins ?? [ADMIN_A, ADMIN_B]).map((user_id) => ({ user_id }));
      if (sql.includes('FROM users u')) return memberIds.filter((id) => asked(values[1]).includes(id)).map((id) => ({ id, timezone: 'UTC' }));
      // every person paged here has an only-on-shift rule for warnings
      if (sql.includes('FROM user_rules')) {
        const withRule = (id: unknown): id is string => typeof id === 'string' && !(w.adminsWithoutRule === true && (id === ADMIN_A || id === ADMIN_B));
        return asked(values[1]).filter(withRule).map(rule);
      }
      if (sql.includes('FROM user_contacts')) return personContacts.filter((c) => asked(values[0]).includes(c.user_id));
      return undefined;
    };
  }

  const strict: NotifierPolicy = { ...policy, shiftAndQuiet: { ...policy.shiftAndQuiet, onlyOnShiftMutesDirectlyNamed: true } };

  async function page(w: World, options: { policy?: NotifierPolicy } = {}) {
    const { query, statements } = fakeQuery(() => NOW, world(w));
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger, policy: options.policy ?? policy, senders: new Set(['email']), statusAuto: null });
    const taken = row('escalation');
    if (taken.message.kind !== 'incident') throw new Error('expected an incident row');
    const outcome = await handler.handle({ ...taken, message: { kind: 'incident', payload: { ...taken.message.payload, severity: 'warning', reason: 'opened', audience: 'step0' } } });
    const inserted = statements
      .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
      .map((s) => JSON.parse(String(s.values[2])) as { target: { userId?: string; contactId?: string } });
    const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
    return { outcome, targets: inserted.map((d) => d.target), problems: Array.isArray(problems) ? problems : [], statements };
  }

  it('control: while GONE is a member the rotation puts GONE on call and pages GONE, not COVER', async () => {
    const { targets } = await page({ targets: [scheduleTarget], goneIsMember: true });
    expect(targets).toEqual([{ type: 'contact', userId: GONE, contactId: CONTACT_GONE }]);
  });

  it('a schedule target pages the cover (on shift for their only_on_shift rule); the one who left gets nothing', async () => {
    const { outcome, targets, problems, statements } = await page({ targets: [scheduleTarget] });
    expect(outcome).toEqual({ kind: 'sent' });
    expect(targets).toEqual([{ type: 'contact', userId: COVER, contactId: CONTACT_COVER }]);
    expect(problems).not.toContain('notifier.person_unknown');
    expect(problems).not.toContain('notifier.person_not_on_shift');
    // the membership of the layer members is read with the statement of the escalation resolver
    const read = statements.find((s) => s.sql.includes('FROM memberships') && s.sql.includes('user_id = ANY'));
    expect(read?.sql).toBe('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])');
    expect(read?.values).toEqual([ORG, [GONE, COVER]]);
  });

  it('only_on_shift: the cover named directly is on shift and gets the page (Q-30 muting the directly named); off shift they would not', async () => {
    expect((await page({ targets: [{ type: 'user', userId: COVER }] }, { policy: strict })).targets).toEqual([{ type: 'contact', userId: COVER, contactId: CONTACT_COVER }]);
    // control: while GONE is a member COVER is off shift, and the same rule mutes the same page
    const off = await page({ targets: [{ type: 'user', userId: COVER }], goneIsMember: true }, { policy: strict });
    expect(off.targets).toEqual([]);
    expect(off.problems).toContain('notifier.person_not_on_shift');
  });

  it('a step whose every direct user left pages the admins in their place, as the escalation resolver (reported, never the ids)', async () => {
    const { targets, problems } = await page({ targets: [{ type: 'user', userId: GONE }], adminsWithoutRule: true });
    // ADMIN_A has the verified contact; ADMIN_B only an unverified one (reported)
    expect(targets).toEqual([{ type: 'contact', userId: ADMIN_A, contactId: CONTACT_A }]);
    expect(problems).toEqual(expect.arrayContaining(['notifier.departed_targets', 'notifier.person_without_contact']));
    expect(problems).not.toContain('notifier.person_unknown');
    expect(JSON.stringify(problems)).not.toContain(GONE);
  });

  it('the admins of that fallback are not named directly: their only-on-shift rule applies (off shift, muted) as for core fallback', async () => {
    const { targets, problems } = await page({ targets: [{ type: 'user', userId: GONE }] }, { policy: strict });
    expect(targets).toEqual([]);
    expect(problems).toEqual(expect.arrayContaining(['notifier.departed_targets', 'notifier.person_not_on_shift']));
  });

  it('a step with a direct user who left and another target pages the other one only; no admins', async () => {
    const withCover = await page({ targets: [{ type: 'user', userId: GONE }, { type: 'user', userId: COVER }] });
    expect(withCover.targets).toEqual([{ type: 'contact', userId: COVER, contactId: CONTACT_COVER }]);
    expect(withCover.problems).toContain('notifier.departed_targets');
    const withSchedule = await page({ targets: [{ type: 'user', userId: GONE }, scheduleTarget] });
    expect(withSchedule.targets).toEqual([{ type: 'contact', userId: COVER, contactId: CONTACT_COVER }]);
  });

  it('an id that can never be a member counts as left and is never sent to the database; nobody left and no admin is reported', async () => {
    const odd = await page({ targets: [{ type: 'user', userId: 'not-a-uuid' }], admins: [] });
    expect(odd.targets).toEqual([]);
    expect(odd.problems).toEqual(expect.arrayContaining(['notifier.departed_targets', 'notifier.nobody.no_targets']));
    const reads = odd.statements.filter((s) => s.sql.includes('user_id = ANY'));
    expect(reads.every((s) => !JSON.stringify(s.values).includes('not-a-uuid'))).toBe(true);
  });

  it('nobody left: nothing reported', async () => {
    expect((await page({ targets: [{ type: 'user', userId: COVER }] })).problems).not.toContain('notifier.departed_targets');
  });

  it('a schedule core cannot use (same_person_both_layers not a boolean, as the escalation) is left out and reported: its target pages the admins', async () => {
    const { targets, problems } = await page({ targets: [scheduleTarget], samePerson: null, adminsWithoutRule: true });
    expect(problems).toEqual(expect.arrayContaining(['notifier.schedule_unreadable', 'notifier.schedule_problems']));
    expect(targets).toEqual([{ type: 'contact', userId: ADMIN_A, contactId: CONTACT_A }]);
  });
});
