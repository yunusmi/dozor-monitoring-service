// The admins audience of the fan-out (reason escalation_invalid, written by the escalation timer): the targets are the admins of the
// environment, never the plan of the incident.
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeTenant, memoryLogger } from './fakes.test-support.ts';
import { eventOf, FanoutHandler, stepIndexOf } from './fanout.ts';
import { incidentNotifyPayload } from './payload.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const ADMIN_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const ADMIN_B = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const CONTACT_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const NOW = Date.UTC(2026, 0, 5, 12);

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

/** The incident has a plan that names somebody else: the page must not follow it. */
const answer: Answer = (sql) => {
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
        escalation_policy_snapshot: null,
        escalation_plan_base: 0,
        escalation_level: 0,
      },
    ];
  }
  if (sql.includes('FROM memberships')) return [{ user_id: ADMIN_A }, { user_id: ADMIN_B }];
  if (sql.includes('FROM users u')) return [{ id: ADMIN_A, timezone: 'UTC' }, { id: ADMIN_B, timezone: 'UTC' }];
  // ADMIN_A has a verified email, ADMIN_B has only an unverified one
  if (sql.includes('FROM user_contacts')) {
    return [
      { user_id: ADMIN_A, id: CONTACT_A, type: 'email', value: 'a@example.test', verified_at: new Date(NOW - 1000) },
      { user_id: ADMIN_B, id: '0190a1b2-c3d4-7e5f-8a9b-0000000000c2', type: 'email', value: 'b@example.test', verified_at: null },
    ];
  }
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

describe('admins audience', () => {
  it('eventOf is escalation and stepIndexOf is null', () => {
    expect(eventOf('admins', 'warning')).toBe('escalation');
    const payload = incidentNotifyPayload({ incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' });
    expect(stepIndexOf(payload, { planBase: 0, escalationLevel: 2 }, policy)).toBeNull();
  });

  it('pages the admins of the environment, reports escalation_invalid, and reports an admin without a verified contact', async () => {
    const { query, statements } = fakeQuery(() => NOW, answer);
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: fakeTenant(query), logger, policy, senders: new Set(['email']) });
    expect(await handler.handle(row('admins'))).toEqual({ kind: 'sent' });
    const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
    expect(problems).toEqual(expect.arrayContaining(['notifier.escalation_invalid', 'notifier.person_without_contact']));
    const inserted = statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[2])) as Record<string, unknown>);
    // one mail, to the admin with the verified contact; the event is the template event of an escalation
    expect(inserted).toEqual([
      expect.objectContaining({ source: 'delivery', channel: 'email', event: 'escalation', target: { type: 'contact', userId: ADMIN_A, contactId: CONTACT_A } }),
    ]);
  });
});
