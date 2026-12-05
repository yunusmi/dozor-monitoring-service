// T-212: who is paged is the person on call at the decision instant (payload.at), not when the relay sends; a row without `at` falls
// back to the created_at of the outbox row.
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeTenant, memoryLogger } from './fakes.test-support.ts';
import { FanoutHandler, stepIndexOf } from './fanout.ts';
import { incidentNotifyPayload, type IncidentNotify } from './payload.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const BEFORE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1'; // on call until the handoff
const AFTER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2'; // on call after it
const CONTACT = (id: string): string => id.replace(/a(\d)$/, 'c$1');
const DECISION = Date.UTC(2026, 0, 5, 12);
const HANDOFF = DECISION + 60_000;
const RELAY = HANDOFF + 120_000; // the relay is late: it runs after the handoff

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

const snapshot = {
  policyId: 'p-1',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [{ delayMin: 0, targets: [{ type: 'schedule', scheduleId: SCHEDULE, layer: 'primary' }] }],
};

const at = (value: unknown): number => (value instanceof Date ? value.getTime() : Number.NaN);

/** BEFORE is on call until HANDOFF, AFTER from then on: an override of AFTER that starts at the handoff, over a rotation of BEFORE. */
const answer: Answer = (sql, values) => {
  const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
  if (sql.includes('FROM incidents i')) {
    return [
      {
        id: INCIDENT, number: 7, title: 'gateway', status: 'triggered', severity: 'critical', env_id: ENV, env_name: 'prod', service_name: 'api',
        started_at: new Date(DECISION - 60_000), escalation_policy_snapshot: snapshot, escalation_plan_base: 0, escalation_level: 0,
      },
    ];
  }
  if (sql.includes('FROM schedules')) {
    return [{ id: SCHEDULE, timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00:00', anchor_date: '2026-01-05', same_person_both_layers: true }];
  }
  if (sql.includes('FROM schedule_layers')) {
    return [{ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: [BEFORE], offset_days: 0, restrictions: null }];
  }
  if (sql.includes('FROM schedule_overrides')) {
    const when = at(values[1]);
    const o = { id: '0190a1b2-c3d4-7e5f-8a9b-0000000000e1', schedule_id: SCHEDULE, kind: 'manual', user_id: AFTER, starts_at: new Date(HANDOFF), ends_at: new Date(HANDOFF + 3_600_000), created_by: null, created_at: new Date(DECISION - 3_600_000) };
    return o.starts_at.getTime() <= when && when < o.ends_at.getTime() ? [o] : [];
  }
  if (sql.includes('FROM memberships')) return [{ user_id: BEFORE }];
  if (sql.includes('FROM users u')) return [BEFORE, AFTER].filter((id) => asked(values[1]).includes(id)).map((id) => ({ id, timezone: 'UTC' }));
  if (sql.includes('FROM user_contacts')) {
    return [BEFORE, AFTER]
      .filter((id) => asked(values[0]).includes(id))
      .map((id) => ({ user_id: id, id: CONTACT(id), type: 'email', value: 'x@example.test', verified_at: new Date(DECISION - 1000) }));
  }
  return undefined;
};

const base = { incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' } as const;

function row(payload: IncidentNotify): TakenRow {
  return { orgId: ORG, id: '10', kind: 'notify', message: { kind: 'incident', payload }, attempts: 0, maxAttempts: 5, createdAtMs: DECISION, dueAtMs: null, nowMs: RELAY };
}

async function paged(payload: IncidentNotify): Promise<string[]> {
  const { query, statements } = fakeQuery(() => RELAY, answer);
  const handler = new FanoutHandler({ app: fakeTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']) });
  await handler.handle(row(payload));
  return statements
    .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
    .map((s) => (JSON.parse(String(s.values[2])) as { target: { userId: string } }).target.userId);
}

describe('T-212 decision instant', () => {
  it('a handoff between the decision and the relay: the person on call at the decision is paged', async () => {
    expect(await paged(incidentNotifyPayload({ ...base, at: DECISION, planBase: 0 }))).toEqual([BEFORE]);
  });

  it('control: the same instant as the relay time pages the person who came on call at the handoff', async () => {
    expect(await paged(incidentNotifyPayload({ ...base, at: RELAY, planBase: 0 }))).toEqual([AFTER]);
  });

  it('an old payload without at falls back to created_at (the decision), never to the relay time', async () => {
    expect(await paged(incidentNotifyPayload(base))).toEqual([BEFORE]);
  });

  it('planBase of the payload decides the step of step0, the stored one is the fallback', () => {
    const p = incidentNotifyPayload({ ...base, planBase: 3 });
    expect(stepIndexOf({ ...p, planBase: 3 }, { planBase: 3, escalationLevel: 5 }, policy)).toBe(3);
  });
});
