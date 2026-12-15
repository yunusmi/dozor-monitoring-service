// T-240: the shared row mapper and statements of an incident (apps/worker and apps/api import exactly these).
import type { Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import {
  changeStatement,
  columnList,
  columnValue,
  eventsStatement,
  INCIDENT_COLUMN_NAMES,
  INCIDENT_COLUMNS,
  INCIDENT_NULLS,
  ms,
  nullsFor,
  PATCH_COLUMNS,
  toIncident,
} from './rows.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ID = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const T0 = Date.UTC(2026, 11, 5, 10);

const row = {
  id: ID,
  kind: 'check',
  env_id: 'env',
  root_check_id: 'chk',
  root_service_id: null,
  agent_id: undefined,
  severity: 'critical',
  status: 'acknowledged',
  started_at: new Date(T0),
  acked_at: new Date(T0 + 1),
  acked_by: 'u-1',
  resolved_at: null,
  escalated: true,
  escalation_level: 2,
  escalation_plan_base: 1,
  last_notified_at: new Date(T0 + 2),
  last_step_at: new Date(T0 + 3),
  last_alert_at: new Date(T0 + 4),
  escalate_at: null,
  escalation_waits: { 1: 'quiet' },
  maintenance: false,
  grouped_into: null,
  opened_round_at: new Date(T0 - 1),
  closed_round_at: null,
};

describe('columns', () => {
  it('the select list is the 24 bare names of core Incident, one NULL each', () => {
    expect(INCIDENT_COLUMNS).toBe(
      'id, kind, env_id, root_check_id, root_service_id, agent_id, severity, status, started_at, acked_at, acked_by, resolved_at, ' +
        'escalated, escalation_level, escalation_plan_base, last_notified_at, last_step_at, last_alert_at, escalate_at, escalation_waits, ' +
        'maintenance, grouped_into, opened_round_at, closed_round_at',
    );
    expect(INCIDENT_COLUMN_NAMES).toHaveLength(24);
    expect(INCIDENT_NULLS.split(', ')).toEqual(Array.from({ length: 24 }, () => 'NULL'));
    expect(Object.isFrozen(INCIDENT_COLUMN_NAMES)).toBe(true);
    expect(nullsFor(['a', 'b'])).toBe('NULL, NULL');
  });

  it('columnList refuses an empty list, a name that is not bare and a repeated name', () => {
    expect(() => columnList([])).toThrow(/empty/);
    for (const bad of ['a.b', '"a"', 'a, b', 'count(*)', 'A', '1a', '']) expect(() => columnList([bad]), bad).toThrow(/not a bare column name/);
    expect(() => columnList(['a', 'a'])).toThrow(/repeats/);
    expect(() => columnList(['x'.repeat(500) + '!'])).toThrow(/not a bare column name: "x{80}"/);
  });

  it('every patch key writes a column of the select list or the plan base', () => {
    for (const column of Object.values(PATCH_COLUMNS)) expect(INCIDENT_COLUMN_NAMES).toContain(column);
  });
});

describe('toIncident', () => {
  it('maps every column; timestamps become epoch ms, missing ids null', () => {
    const incident: Incident = toIncident(row);
    expect(incident).toEqual({
      id: ID,
      kind: 'check',
      envId: 'env',
      rootCheckId: 'chk',
      rootServiceId: null,
      agentId: null,
      severity: 'critical',
      status: 'acknowledged',
      startedAt: T0,
      ackedAt: T0 + 1,
      ackedBy: 'u-1',
      resolvedAt: null,
      escalated: true,
      escalationLevel: 2,
      planBase: 1,
      lastNotifiedAt: T0 + 2,
      lastStepAt: T0 + 3,
      lastAlertAt: T0 + 4,
      escalateAt: null,
      escalationWaits: { 1: 'quiet' },
      maintenance: false,
      groupedInto: null,
      openedRoundAt: T0 - 1,
      closedRoundAt: null,
    });
  });

  it('a broken timestamp is NaN, never a value; a missing start is NaN, never null', () => {
    expect(ms('2026-01-01')).toBeNaN();
    expect(ms(T0)).toBeNaN();
    expect(ms(null)).toBeNull();
    expect(ms(undefined)).toBeNull();
    const broken = toIncident({ ...row, started_at: null, acked_at: 'yesterday', escalation_waits: undefined, acked_by: 7 });
    expect(broken.startedAt).toBeNaN();
    expect(broken.ackedAt).toBeNaN();
    expect(broken.ackedBy).toBeNull();
    expect(broken.escalationWaits).toBeNull();
  });
});

describe('changeStatement', () => {
  it('writes the patch in the fixed key order and proves every expectation, instants as dates', () => {
    const s = changeStatement(ORG, {
      incidentId: ID,
      patch: { escalateAt: T0, status: 'acknowledged', ackedBy: 'u-1', ackedAt: T0 },
      expect: { status: 'triggered', escalateAt: null, escalationLevel: 0 },
    });
    expect(s.sql).toBe(
      'UPDATE incidents SET status = $3, acked_at = $4, acked_by = $5, escalate_at = $6 WHERE org_id = $1 AND id = $2 ' +
        'AND status IS NOT DISTINCT FROM $7 AND escalation_level IS NOT DISTINCT FROM $8 AND escalate_at IS NOT DISTINCT FROM $9 RETURNING id',
    );
    expect(s.values).toEqual([ORG, ID, 'acknowledged', new Date(T0), 'u-1', new Date(T0), 'triggered', 0, null]);
  });

  it('an empty patch writes the status back and still proves its expectations', () => {
    const s = changeStatement(ORG, { incidentId: ID, patch: {}, expect: { lastStepAt: T0 } });
    expect(s.sql).toBe('UPDATE incidents SET status = status WHERE org_id = $1 AND id = $2 AND last_step_at IS NOT DISTINCT FROM $3 RETURNING id');
    expect(s.values).toEqual([ORG, ID, new Date(T0)]);
  });

  it('a patch value of null is written, an absent one is not; columnValue converts only instants', () => {
    const s = changeStatement(ORG, { incidentId: ID, patch: { groupedInto: null }, expect: {} });
    expect(s.sql).toBe('UPDATE incidents SET grouped_into = $3 WHERE org_id = $1 AND id = $2 RETURNING id');
    expect(s.values).toEqual([ORG, ID, null]);
    expect(columnValue('escalationLevel', 3)).toBe(3);
    expect(columnValue('lastStepAt', T0)).toEqual(new Date(T0));
    expect(columnValue('lastStepAt', undefined)).toBeNull();
  });
});

describe('eventsStatement', () => {
  it('nothing for no events; one INSERT with four parameters per event after the company and the incident', () => {
    expect(eventsStatement(ORG, ID, [], () => 'x')).toBeNull();
    let n = 0;
    const s = eventsStatement(
      ORG,
      ID,
      [
        { type: 'opened', at: T0, actorId: null, data: { severity: 'critical' } },
        { type: 'notified', at: T0, actorId: 'u-1', data: { reason: 'opened' } },
      ],
      () => `e-${String(++n)}`,
    );
    expect(s?.sql).toBe(
      'INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $3, $2, $4, $5, $6::jsonb), ($1, $7, $2, $8, $9, $10::jsonb)',
    );
    expect(s?.values).toEqual([ORG, ID, 'e-1', 'opened', null, '{"severity":"critical"}', 'e-2', 'notified', 'u-1', '{"reason":"opened"}']);
  });
});
