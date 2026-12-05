// The admins audience of the fan-out (reason escalation_invalid, written by the escalation timer): the targets are the admins of the
// environment, never the plan of the incident.
import { MAX_ADMINS } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { ADMINS_PAGE_INTERIM_Q103, type AdminsPagePolicy, type NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeTenant, memoryLogger } from './fakes.test-support.ts';
import { eventOf, FanoutHandler, stepIndexOf } from './fanout.ts';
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
