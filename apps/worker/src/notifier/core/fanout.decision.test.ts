// T-212: who is paged is the person on call at the decision instant (payload.at), not when the relay sends; a row without `at` falls
// back to the created_at of the outbox row.
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeSavepointTenant, memoryLogger } from './fakes.test-support.ts';
import { FanoutHandler, stepIndexOf } from './fanout.ts';
import { incidentNotifyPayload, type IncidentNotify } from './payload.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const BEFORE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1'; // on call until the handoff
const AFTER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2'; // on call after it
const ADMIN = '0190a1b2-c3d4-7e5f-8a9b-0000000000a9'; // an admin who is on no schedule: the admins fallback cannot page BEFORE or AFTER
const CONTACT = (id: string): string => id.replace(/a(\d)$/, 'c$1');
const DECISION = Date.UTC(2026, 0, 5, 12);
const HANDOFF = DECISION + 60_000;
const RELAY = HANDOFF + 120_000; // the relay is late: it runs after the handoff

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: 'deliver',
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
  if (sql.includes('FROM oncall_vacations')) return [];
  if (sql.includes('FROM schedule_overrides')) {
    const when = at(values[1]);
    const o = { id: '0190a1b2-c3d4-7e5f-8a9b-0000000000e1', schedule_id: SCHEDULE, kind: 'manual', user_id: AFTER, starts_at: new Date(HANDOFF), ends_at: new Date(HANDOFF + 3_600_000), created_by: null, created_at: new Date(DECISION - 3_600_000) };
    return o.starts_at.getTime() <= when && when < o.ends_at.getTime() ? [o] : [];
  }
  // the members among the ids asked (load.ts membersAmong: BEFORE and AFTER are members), else the admins of the environment (loadAdmins)
  if (sql.includes('FROM memberships') && sql.includes('user_id = ANY')) return [BEFORE, AFTER, ADMIN].filter((id) => asked(values[1]).includes(id)).map((user_id) => ({ user_id }));
  if (sql.includes('FROM memberships')) return [{ user_id: ADMIN }];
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
  const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']) });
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

  it('the stepIndexOf of step0 is the plan base it is given', () => {
    expect(stepIndexOf(incidentNotifyPayload(base), { planBase: 3, escalationLevel: 5 }, policy)).toBe(3);
  });
});

/** A two-level plan of direct users: level 0 pages BEFORE, level 1 pages AFTER. The stored state of the incident is a parameter. */
function planned(stored: { planBase: number; level: number }): Answer {
  const two = {
    ...snapshot,
    levels: [
      { delayMin: 5, targets: [{ type: 'user', userId: BEFORE }] },
      { delayMin: 0, targets: [{ type: 'user', userId: AFTER }] },
    ],
  };
  return (sql, values) => {
    if (sql.includes('FROM incidents i')) {
      const [incident] = answer(sql, values) ?? [];
      return [{ ...incident, escalation_policy_snapshot: two, escalation_plan_base: stored.planBase, escalation_level: stored.level }];
    }
    return answer(sql, values);
  };
}

async function pagedWith(stored: Answer, payload: IncidentNotify): Promise<string[]> {
  const { query, statements } = fakeQuery(() => RELAY, stored);
  const handler = new FanoutHandler({ app: fakeSavepointTenant(query), logger: memoryLogger(), policy, senders: new Set(['email']) });
  await handler.handle(row(payload));
  return statements
    .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
    .map((s) => (JSON.parse(String(s.values[2])) as { target: { userId: string } }).target.userId);
}

describe('T-212 plan base', () => {
  const escalation = { ...base, reason: 'escalation', audience: 'escalation' } as const;

  it('an escalation with its index uses the plan base of the payload, not the one stored after a restart that followed the decision', async () => {
    // stored base 3: the stored base would make index 1 the first level of a newer plan (BEFORE); the decision's base 0 makes it level 1
    expect(await pagedWith(planned({ planBase: 3, level: 4 }), incidentNotifyPayload({ ...escalation, index: 1, planBase: 0, at: DECISION }))).toEqual([AFTER]);
    // an old payload without planBase reads the stored one
    expect(await pagedWith(planned({ planBase: 3, level: 4 }), incidentNotifyPayload({ ...escalation, index: 1 }))).toEqual([BEFORE]);
  });

  it('an audience whose index is the stored level (incident) reads the stored plan base, not the payload one', async () => {
    const incident = { ...base, reason: 'severity_raised', audience: 'incident' } as const;
    // level 1 of a plan based at 1 is its first level (BEFORE); the payload base 0 would have given level 1 (AFTER)
    expect(await pagedWith(planned({ planBase: 1, level: 1 }), incidentNotifyPayload({ ...incident, planBase: 0, at: DECISION }))).toEqual([BEFORE]);
  });

  // T-306: for step0 the index IS the plan base, so any two sound bases page the same first level; what the branch decides is which
  // base is read at all. A stored base no plan accepts (here -1) makes the difference visible: it reaches the lookup only if the payload
  // base is ignored, and the lookup refuses it (the admins are paged instead of the first level, a policy_unreadable problem).
  it('step0 with a payload plan base never reads the stored one', async () => {
    const run = async (payload: IncidentNotify): Promise<{ paged: string[]; problems: unknown }> => {
      const { query, statements } = fakeQuery(() => RELAY, planned({ planBase: -1, level: 0 }));
      const logger = memoryLogger();
      await new FanoutHandler({ app: fakeSavepointTenant(query), logger, policy, senders: new Set(['email']) }).handle(row(payload));
      return {
        paged: statements
          .filter((s) => s.sql.startsWith('INSERT INTO outbox'))
          .map((s) => (JSON.parse(String(s.values[2])) as { target: { userId: string } }).target.userId),
        problems: logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'],
      };
    };
    const stamped = await run(incidentNotifyPayload({ ...base, planBase: 0, at: DECISION }));
    expect(stamped).toEqual({ paged: [BEFORE], problems: undefined });
    // control: the same row without a payload base reads the stored one, which the lookup refuses
    const old = await run(incidentNotifyPayload({ ...base, at: DECISION }));
    expect(old.paged).not.toContain(BEFORE);
    expect(old.problems).toEqual(expect.arrayContaining([expect.stringMatching(/^notifier\.policy_unreadable\./)]));
  });
});
