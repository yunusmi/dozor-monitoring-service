import { MAX_ADMINS, type PolicySnapshot } from '@dozor/core/oncall';
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { OnCallResolver, planBaseOf } from './resolver.ts';
import { CHANNEL, ENV, INCIDENT, ORG, scriptedQuery, T0, USER_A, USER_B } from './testing.ts';

const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000005c1';
const OWNER = '0190a1b2-c3d4-7e5f-8a9b-00000000f001';
const ADMIN = '0190a1b2-c3d4-7e5f-8a9b-00000000f002';

/** Level 1: the primary of the schedule; level 2: user B; level 3: a channel; one repeat. */
const COPY: PolicySnapshot = {
  policyId: 'p-1',
  version: 3,
  repeatTimes: 1,
  repeatPauseMin: 15,
  levels: [
    { delayMin: 5, targets: [{ type: 'schedule', scheduleId: SCHEDULE, layer: 'primary' }] },
    { delayMin: 5, targets: [{ type: 'user', userId: USER_B }] },
    { delayMin: 0, targets: [{ type: 'channel', channelId: CHANNEL }] },
  ],
};

interface Db {
  readonly incident?: Row | null;
  readonly members?: readonly string[];
  readonly admins?: readonly string[];
  readonly schedules?: boolean;
  /** Calendar vacations (T-263) as the database answers the query of the instant asked. */
  readonly vacations?: readonly Row[];
}

function db(o: Db = {}) {
  const incident = o.incident === undefined ? { env_id: ENV, severity: 'critical', escalation_level: 0, escalation_plan_base: 0, escalation_policy_snapshot: COPY } : o.incident;
  const members = new Set(o.members ?? [USER_A, USER_B]);
  return scriptedQuery([
    [/FROM incidents/, () => (incident === null ? [] : [incident])],
    [/role IN \('owner', 'admin'\)/, () => (o.admins ?? [OWNER, ADMIN]).map((user_id) => ({ user_id }))],
    [
      /FROM schedules WHERE/,
      () =>
        o.schedules === false
          ? []
          : [{ id: SCHEDULE, timezone: 'Europe/Berlin', handoff_dow: 1, handoff_time: '10:00:00', anchor_date: '2026-11-30', same_person_both_layers: false }],
    ],
    [/FROM schedule_layers/, () => [{ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: [USER_A], offset_days: 0, restrictions: null }]],
    [/FROM oncall_vacations/, (values) => (o.vacations ?? []).filter((v) => (v['starts_at'] as Date) <= (values[1] as Date) && (v['ends_at'] as Date) > (values[1] as Date))],
    [/FROM schedule_overrides/, () => []],
    [/FROM memberships WHERE org_id = \$1 AND user_id = ANY/, (values) => (values[1] as string[]).filter((u) => members.has(u)).map((user_id) => ({ user_id }))],
  ]);
}

const resolver = new OnCallResolver();

describe('planBaseOf', () => {
  it('uses the stored base for the current plan and the start of its own plan for an older index', () => {
    expect(planBaseOf(4, 0, 6)).toBe(0);
    expect(planBaseOf(7, 6, 6)).toBe(6);
    expect(planBaseOf(6, 6, 6)).toBe(6);
    expect(planBaseOf(5, 6, 6)).toBe(0);
    expect(planBaseOf(13, 18, 6)).toBe(12);
  });
});

describe('OnCallResolver', () => {
  it('step 0 goes to whoever the schedule puts on call at the instant asked', async () => {
    const { query } = db();
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0)).toEqual({
      kind: 'people',
      index: 0,
      recipients: [{ type: 'user', userId: USER_A, via: { scheduleId: SCHEDULE, layer: 'primary' }, muted: false }],
      warnings: [],
      departed: [],
    });
  });

  it('nobody on call pages the owners and admins who may see the environment (Q-40: onNobody notify_admins)', async () => {
    const { query, calls } = db({ members: [USER_B] });
    const resolved = await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0);
    expect(resolved).toMatchObject({
      kind: 'people',
      recipients: [
        { type: 'user', userId: OWNER, fallback: { to: 'admins', reason: 'all_on_vacation' } },
        { type: 'user', userId: ADMIN, fallback: { to: 'admins', reason: 'all_on_vacation' } },
      ],
    });
    const admins = calls.find((c) => c.sql.includes("role IN ('owner', 'admin')"));
    expect(admins?.sql).toMatch(/scope_kind = 'all' OR \$2::uuid = ANY \(env_scope\)/);
    expect(admins?.sql).toMatch(/ORDER BY role = 'owner' DESC/);
    expect(admins?.values).toEqual([ORG, ENV, MAX_ADMINS + 1]);
  });

  it('T-263: a calendar vacation of the one on call pages the admins from its first instant to its exclusive end, read once', async () => {
    const vacations = [{ user_id: USER_A, starts_at: new Date(T0), ends_at: new Date(T0 + 60_000) }];
    const at = async (time: number) => {
      const { query, calls } = db({ vacations });
      const resolved = await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, time);
      expect(calls.filter((c) => c.sql.includes('FROM oncall_vacations'))).toHaveLength(1);
      return resolved;
    };
    const away = { type: 'user', userId: OWNER, fallback: { to: 'admins', reason: 'all_on_vacation' } };
    expect(await at(T0)).toMatchObject({ kind: 'people', recipients: [away, { userId: ADMIN }] });
    expect(await at(T0 + 59_999)).toMatchObject({ kind: 'people', recipients: [away, { userId: ADMIN }] });
    expect(await at(T0 + 60_000)).toMatchObject({ kind: 'people', recipients: [{ type: 'user', userId: USER_A }] });
    expect(await at(T0 - 1)).toMatchObject({ kind: 'people', recipients: [{ type: 'user', userId: USER_A }] });
  });

  it('an unknown schedule pages the admins too; without any admin an explicit nobody stays', async () => {
    const { query } = db({ schedules: false });
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0)).toMatchObject({
      recipients: [
        { userId: OWNER, fallback: { to: 'admins', reason: 'unknown_schedule' } },
        { userId: ADMIN, fallback: { to: 'admins', reason: 'unknown_schedule' } },
      ],
    });
    const lonely = db({ schedules: false, admins: [] });
    expect(await resolver.resolve({ query: lonely.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0)).toMatchObject({
      recipients: [{ type: 'nobody', scheduleId: SCHEDULE, layer: 'primary', reason: 'unknown_schedule' }],
    });
  });

  it('an escalation message goes to the targets of its step; a direct target who left is reported, not paged', async () => {
    const { query } = db();
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 1 }, T0)).toMatchObject({
      index: 1,
      recipients: [{ type: 'user', userId: USER_B, via: null }],
      departed: [],
    });
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 2 }, T0)).toMatchObject({
      recipients: [{ type: 'channel', channelId: CHANNEL }],
    });
    // The only target of the step left: it is taken out before the targets are resolved, and the admins are paged instead (Q-40).
    const gone = db({ members: [USER_A] });
    expect(await resolver.resolve({ query: gone.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 1 }, T0)).toEqual({
      kind: 'people',
      index: 1,
      recipients: [OWNER, ADMIN].map((userId) => ({ type: 'user', userId, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } })),
      warnings: [],
      departed: [USER_B],
    });
    // ... and without any admin an explicit nobody stays.
    const alone = db({ members: [USER_A], admins: [] });
    expect(await resolver.resolve({ query: alone.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 1 }, T0)).toMatchObject({
      recipients: [{ type: 'nobody', reason: 'no_targets' }],
      departed: [USER_B],
    });
  });

  it('a step with a target who left and another target pages the other one only, and reports the one who left', async () => {
    const mixed: PolicySnapshot = { ...COPY, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: USER_B }, { type: 'channel', channelId: CHANNEL }, { type: 'user', userId: 'not-a-uuid' }] }] };
    const incident = { env_id: ENV, severity: 'critical', escalation_level: 0, escalation_plan_base: 0, escalation_policy_snapshot: mixed };
    const { query, calls } = db({ incident, members: [USER_A] });
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0)).toEqual({
      kind: 'people',
      index: 0,
      recipients: [{ type: 'channel', channelId: CHANNEL }],
      warnings: [],
      departed: [USER_B, 'not-a-uuid'],
    });
    // Only uuids are asked for (the column is uuid).
    expect(calls.find((c) => c.sql.includes('user_id = ANY'))?.values[1]).toEqual([USER_B]);
  });

  it('the admins audience is the owners and admins of the environment, without a fallback mark', async () => {
    const { query } = db();
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'admins' }, T0)).toEqual({
      kind: 'admins',
      recipients: [OWNER, ADMIN].map((userId) => ({ type: 'user', userId, via: null, muted: false })),
      warnings: [],
    });
    const many = db({ admins: Array.from({ length: MAX_ADMINS + 1 }, (_, i) => `0190a1b2-c3d4-7e5f-8a9b-${String(i).padStart(12, '0')}`) });
    const resolved = await resolver.resolve({ query: many.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'admins' }, T0);
    expect(resolved.kind === 'admins' ? [resolved.recipients.length, resolved.warnings] : null).toEqual([MAX_ADMINS, [{ code: 'admins_truncated' }]]);
  });

  it('the second cycle repeats the levels; after a restart an older index still resolves in its own plan', async () => {
    const { query } = db();
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 4 }, T0)).toMatchObject({
      recipients: [{ userId: USER_B }],
    });
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index: 6 }, T0)).toEqual({ kind: 'past_end' });
    const restarted = db({ incident: { env_id: ENV, severity: 'critical', escalation_level: 7, escalation_plan_base: 6, escalation_policy_snapshot: COPY } });
    const at = (index: number) => resolver.resolve({ query: restarted.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'escalation', index }, T0);
    expect(await at(7)).toMatchObject({ recipients: [{ userId: USER_B }] });
    expect(await at(5)).toMatchObject({ recipients: [{ type: 'channel' }] });
    // The current audience of the incident is its last step sent.
    expect(await resolver.resolve({ query: restarted.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'incident' }, T0)).toMatchObject({
      index: 7,
      recipients: [{ userId: USER_B }],
    });
  });

  it('repeat and recovery follow the routes; a missing incident is gone', async () => {
    const { query, calls } = db();
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'repeat' }, T0)).toEqual({ kind: 'routes' });
    expect(await resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, audience: 'recovery' }, T0)).toEqual({ kind: 'routes' });
    expect(calls).toHaveLength(0);
    const gone = db({ incident: null });
    expect(await resolver.resolve({ query: gone.query, orgId: ORG }, { incidentId: INCIDENT, audience: 'step0' }, T0)).toEqual({ kind: 'gone' });
    expect(await resolver.resolve({ query: gone.query, orgId: ORG }, { incidentId: 'x', audience: 'step0' }, T0)).toEqual({ kind: 'gone' });
  });

  it('what cannot be resolved is "broken" with the admins left to page, never an empty list', async () => {
    const ask = async (over: Readonly<Record<string, unknown>>, request: { audience: 'escalation' | 'step0' | 'incident'; index?: number }, at = T0) => {
      const incident = { env_id: ENV, severity: 'critical', escalation_level: 0, escalation_plan_base: 0, escalation_policy_snapshot: COPY, ...over };
      const { query } = db({ incident });
      return resolver.resolve({ query, orgId: ORG }, { incidentId: INCIDENT, ...request }, at);
    };
    expect(await ask({ escalation_policy_snapshot: {} }, { audience: 'step0' })).toEqual({
      kind: 'broken',
      field: expect.stringMatching(/^policy\.invalid_policy\./) as unknown,
      admins: [OWNER, ADMIN],
    });
    expect(await ask({}, { audience: 'escalation' })).toMatchObject({ kind: 'broken', field: 'index' });
    expect(await ask({}, { audience: 'escalation', index: -1 })).toMatchObject({ kind: 'broken', field: 'index' });
    expect(await ask({}, { audience: 'escalation', index: 1.5 })).toMatchObject({ kind: 'broken', field: 'index' });
    expect(await ask({ escalation_level: null }, { audience: 'incident' })).toMatchObject({ kind: 'broken', field: 'index' });
    expect(await ask({ escalation_plan_base: 'x' }, { audience: 'step0' })).toMatchObject({ kind: 'broken', field: 'incident.planBase' });
    expect(await ask({ severity: 'major' }, { audience: 'step0' })).toMatchObject({ kind: 'broken', field: 'incident.severity' });
    expect(await ask({}, { audience: 'step0' }, Number.NaN)).toMatchObject({ kind: 'broken', field: 'at' });
  });
});
