// The admins audience of the fan-out (reason escalation_invalid, written by the escalation timer): the targets are the admins of the
// environment, never the plan of the incident.
import { MAX_ADMINS } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { ADMINS_PAGE_INTERIM_Q103, type AdminsPagePolicy, type NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeTenant, memoryLogger } from './fakes.test-support.ts';
import type { AutoUpdateParams } from '../status/params.ts';
import { eventOf, FanoutHandler, SNOOZE_INTERIM, type SnoozePolicy, stepIndexOf } from './fanout.ts';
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
  const handler = new FanoutHandler({ app: fakeTenant(query), logger, policy, senders: new Set(['email']) });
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
    const handler = new FanoutHandler({ app: fakeTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']) });
    await handler.handle(row('admins'));
    const read = statements.find((s) => s.sql.includes('FROM memberships'));
    expect(read?.sql).toMatch(/ORDER BY role = 'owner' DESC, user_id LIMIT \$3/);
    expect(read?.values).toEqual([ORG, ENV, MAX_ADMINS]);
  });

  it('INTERIM Q-103 parameters: the default is personal rules and the severity of the incident; the other answers are one value each', async () => {
    const run = async (adminsPage?: AdminsPagePolicy) => {
      const { query, statements } = fakeQuery(() => NOW, answer);
      const handler = new FanoutHandler({ app: fakeTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']), ...(adminsPage === undefined ? {} : { adminsPage }) });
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
  async function run(audience: Audience, snoozed: readonly string[], options: { snooze?: SnoozePolicy } = {}) {
    const { query, statements } = fakeQuery(() => NOW, snoozedAnswer(snoozed));
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: fakeTenant(query), logger, policy, senders: new Set(['email']), statusAuto: null, ...options });
    const taken = row('escalation');
    if (taken.message.kind !== 'incident') throw new Error('expected an incident row');
    const outcome = await handler.handle({ ...taken, message: { kind: 'incident', payload: { ...taken.message.payload, reason: audience, audience } } });
    const inserted = statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[2])) as { target: { userId?: string } });
    const read = statements.filter((s) => s.sql.includes('FROM incident_snoozes'));
    const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
    return { outcome, users: inserted.map((d) => d.target.userId), read, problems };
  }

  it('INTERIM: repeats and escalation steps are muted; the first notice, a severity raise and the recovery are not', () => {
    expect(SNOOZE_INTERIM.mutes).toEqual(['repeat', 'escalation']);
  });

  it('a repeat and an escalation step skip the snoozed person (reported); others are paged; the snooze is read on the database clock', async () => {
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

  it('the audiences a snooze does not mute never read the snoozes and page the person', async () => {
    for (const audience of ['step0', 'incident', 'recovery'] as const) {
      const sent = await run(audience, [ENGINEER]);
      expect(sent.read).toHaveLength(0);
      expect(sent.users).toEqual([ENGINEER]);
    }
  });

  it('the policy is one parameter: muting nothing pages a snoozed person', async () => {
    expect((await run('repeat', [ENGINEER], { snooze: { mutes: [] } })).users).toEqual([ENGINEER]);
    expect((await run('recovery', [ENGINEER], { snooze: { mutes: ['recovery'] } })).users).toEqual([]);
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
    const tenant = fakeTenant(query);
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
    const handler = new FanoutHandler({ app: fakeTenant(fakeWithService.query), logger: memoryLogger(), policy, senders: new Set(['email']) });
    await expect(handler.handle(opening())).rejects.toThrow('database down');
    expect(fakeWithService.statements.some((s) => s.sql.startsWith('INSERT INTO outbox'))).toBe(true);
  });
});
