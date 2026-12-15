// T-240: the one incident INSERT of every opening (apps/worker engine and agent sweep, apps/api manual opening).
import type { Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { INCIDENT_INTO, INCIDENT_ROW, incidentValues } from './insert.ts';
import { INCIDENT_COLUMN_NAMES } from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const T0 = Date.UTC(2026, 11, 5, 10);

const incident: Incident = {
  id: '0190a1b2-c3d4-7e5f-8a9b-0000000000d1',
  kind: 'agent_offline',
  envId: '0190a1b2-c3d4-7e5f-8a9b-0000000000e1',
  rootCheckId: null,
  rootServiceId: '0190a1b2-c3d4-7e5f-8a9b-0000000000a1',
  agentId: '0190a1b2-c3d4-7e5f-8a9b-0000000000b1',
  severity: 'warning',
  status: 'triggered',
  startedAt: T0,
  ackedAt: null,
  ackedBy: null,
  resolvedAt: null,
  escalated: false,
  escalationLevel: 0,
  planBase: 0,
  lastNotifiedAt: T0,
  lastStepAt: T0,
  lastAlertAt: T0,
  escalateAt: T0 + 300_000,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: null,
  closedRoundAt: T0 + 1,
};

const columns = (): string[] =>
  /\(([^)]*)\)/
    .exec(INCIDENT_INTO)?.[1]
    ?.split(',')
    .map((c) => c.trim()) ?? [];

describe('incident insert', () => {
  it('names every column of core Incident plus number, title, policy_id and the copy of the policy', () => {
    const names = columns();
    expect(names).toHaveLength(29);
    expect(new Set(names).size).toBe(29);
    for (const name of INCIDENT_COLUMN_NAMES) expect(names).toContain(name);
    expect(names.filter((n) => !INCIDENT_COLUMN_NAMES.includes(n)).sort()).toEqual(['escalation_policy_snapshot', 'number', 'org_id', 'policy_id', 'title']);
  });

  it('one value per column: the number is computed from $1, every other one is a parameter $1..$28 in order', () => {
    const row = INCIDENT_ROW.replace(/\s+/g, ' ');
    expect(row.startsWith('$1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), $3, ')).toBe(true);
    const params = [...row.replace('(SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1)', 'N').matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    expect(params).toEqual(Array.from({ length: 28 }, (_, i) => i + 1));
    expect(row.endsWith('$28::jsonb')).toBe(true);
  });

  it('the values follow the column order; instants are dates, the copy is JSON', () => {
    const snapshot = { policyId: 'admins', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [] };
    const values = incidentValues(ORG, incident, 'Agent offline', { policyId: 'pol-1', snapshot });
    expect(values).toHaveLength(28);
    const byColumn = new Map(columns().filter((c) => c !== 'number').map((c, i) => [c, values[i]]));
    expect(Object.fromEntries(byColumn)).toEqual({
      org_id: ORG,
      id: incident.id,
      kind: 'agent_offline',
      env_id: incident.envId,
      root_check_id: null,
      root_service_id: incident.rootServiceId,
      agent_id: incident.agentId,
      severity: 'warning',
      status: 'triggered',
      title: 'Agent offline',
      started_at: new Date(T0),
      acked_at: null,
      acked_by: null,
      resolved_at: null,
      escalated: false,
      escalation_level: 0,
      escalation_plan_base: 0,
      last_notified_at: new Date(T0),
      last_step_at: new Date(T0),
      last_alert_at: new Date(T0),
      policy_id: 'pol-1',
      escalate_at: new Date(T0 + 300_000),
      escalation_waits: null,
      maintenance: false,
      grouped_into: null,
      opened_round_at: null,
      closed_round_at: new Date(T0 + 1),
      escalation_policy_snapshot: JSON.stringify(snapshot),
    });
  });
});
