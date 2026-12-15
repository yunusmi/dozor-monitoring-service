// T-240: the incident lock and the state of its check, shared by the escalation timer (skip) and a person's action (wait).
import type { Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { checkState, type IncidentQuery, lockIncident } from './lock.ts';
import { INCIDENT_COLUMNS } from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ID = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const T0 = Date.UTC(2026, 11, 5, 10);

function recording(rows: readonly Record<string, unknown>[]): { query: IncidentQuery; calls: { sql: string; values: readonly unknown[] }[] } {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const query: IncidentQuery = (sql, values = []) => {
    calls.push({ sql, values });
    return Promise.resolve(rows);
  };
  return { query, calls };
}

const flat = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: ID,
  kind: 'check',
  envId: ENV,
  rootCheckId: CHECK,
  rootServiceId: null,
  agentId: null,
  severity: 'critical',
  status: 'triggered',
  startedAt: T0,
  ackedAt: null,
  ackedBy: null,
  resolvedAt: null,
  escalated: false,
  escalationLevel: 0,
  planBase: 0,
  lastNotifiedAt: null,
  lastStepAt: null,
  lastAlertAt: null,
  escalateAt: null,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: null,
  closedRoundAt: null,
  ...over,
});

describe('lockIncident', () => {
  it('waits (a person) or skips a locked row (the timer); FOR NO KEY UPDATE, never FOR UPDATE', async () => {
    for (const [mode, tail] of [
      ['wait', 'FOR NO KEY UPDATE'],
      ['skip', 'FOR NO KEY UPDATE SKIP LOCKED'],
    ] as const) {
      const { query, calls } = recording([]);
      expect(await lockIncident(query, ORG, ID, mode)).toBeNull();
      expect(calls).toHaveLength(1);
      expect(flat(calls[0]?.sql ?? '')).toBe(
        `SELECT ${INCIDENT_COLUMNS}, escalation_policy_snapshot FROM incidents WHERE org_id = $1 AND id = $2 ${tail}`,
      );
      expect(calls[0]?.values).toEqual([ORG, ID]);
    }
  });

  it('returns the incident and the stored copy of its policy as it is', async () => {
    const snapshot = { policyId: 'p', levels: 'broken' };
    const { query } = recording([{ id: ID, kind: 'check', env_id: ENV, started_at: new Date(T0), escalation_policy_snapshot: snapshot }]);
    const locked = await lockIncident(query, ORG, ID, 'wait');
    expect(locked?.snapshot).toBe(snapshot);
    expect(locked?.incident).toMatchObject({ id: ID, envId: ENV, startedAt: T0, rootCheckId: null });
  });

  it('an id that is not a UUID is "gone" without a statement', async () => {
    for (const bad of ['', 'inc-1', `${ID} `, `${ID}0`]) {
      const { query, calls } = recording([{ id: bad }]);
      expect(await lockIncident(query, ORG, bad, 'wait')).toBeNull();
      expect(calls).toEqual([]);
    }
  });
});

describe('checkState', () => {
  it('an incident without a usable check (agent, manual, broken id) has neither state and reads nothing', async () => {
    for (const over of [{ kind: 'agent_offline' as const }, { rootCheckId: null }, { rootCheckId: 'chk-1' }]) {
      const { query, calls } = recording([{ present: false, verdict: 'blind' }]);
      expect(await checkState(query, ORG, incident(over))).toEqual({ deleted: false, noData: false });
      expect(calls).toEqual([]);
    }
  });

  it('reads presence in the environment and the newest decided verdict', async () => {
    const { query, calls } = recording([{ present: true, verdict: 'blind' }]);
    expect(await checkState(query, ORG, incident())).toEqual({ deleted: false, noData: true });
    expect(calls[0]?.values).toEqual([ORG, CHECK, ENV]);
    expect(flat(calls[0]?.sql ?? '')).toContain('se.enabled');
    expect(flat(calls[0]?.sql ?? '')).toContain('verdict IS NOT NULL ORDER BY at DESC LIMIT 1');
  });

  it('only `present: true` counts as present and only `blind` as no data; no row is deleted', async () => {
    const state = async (rows: Record<string, unknown>[]) => checkState(recording(rows).query, ORG, incident());
    expect(await state([{ present: 'true', verdict: 'fail' }])).toEqual({ deleted: true, noData: false });
    expect(await state([{ present: true, verdict: null }])).toEqual({ deleted: false, noData: false });
    expect(await state([])).toEqual({ deleted: true, noData: false });
  });
});
