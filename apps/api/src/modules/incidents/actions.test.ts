// A manual resolve by an API token (T-248, T-055 review round 2): the actor of a resolve goes into the `resolved` EVENT only (Q-100
// interim: the events of a token name the token). core `resolve` never sets acked_by, with either ackOnResolve (set_resolved_at sets
// acked_at alone), so the token id never reaches a column that references memberships. Pinned here so that a change of core or of
// INTERIM_ACK_ON_RESOLVE that starts writing acked_by from the actor fails a test instead of a foreign key at run time.
import type { AckOnResolve, Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { applyResolve, INTERIM_ACK_ON_RESOLVE } from './actions.ts';
import type { Query } from './escalate.ts';
import type { Row } from './rows.ts';

const ORG = '0190a5b0-0000-7000-8000-0000000000aa';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
const INCIDENT = '0190a5b0-0000-7000-8000-0000000000d1';
const CHECK = '0190a5b0-0000-7000-8000-0000000000f1';
const TOKEN = '0190a5b0-0000-7000-8000-0000000000b1';
const EVENT = '0190a5b0-0000-7000-8000-0000000000ee';
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

const triggered: Incident = {
  id: INCIDENT,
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
  lastNotifiedAt: T0,
  lastStepAt: T0,
  lastAlertAt: T0,
  escalateAt: T0 + 300_000,
  escalationWaits: null,
  maintenance: false,
  groupedInto: null,
  openedRoundAt: T0 - 30_000,
  closedRoundAt: null,
};

interface Call {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function recording(): { query: Query; calls: Call[] } {
  const calls: Call[] = [];
  const query: Query = (sql, values = []) => {
    calls.push({ sql, values });
    const rows: Row[] = sql.startsWith('UPDATE incidents') ? [{ id: INCIDENT }] : [];
    return Promise.resolve(rows);
  };
  return { query, calls };
}

describe('applyResolve by an API token', () => {
  it('the interim is leave_null (the engine value)', () => {
    expect(INTERIM_ACK_ON_RESOLVE).toBe('leave_null');
  });

  for (const ackOnResolve of ['leave_null', 'set_resolved_at'] as const satisfies readonly AckOnResolve[]) {
    it(`${ackOnResolve}: the token is the actor of the resolved event only, acked_by is never written`, async () => {
      const { query, calls } = recording();
      const outcome = await applyResolve(query, ORG, triggered, TOKEN, T0 + 60_000, () => EVENT, ackOnResolve);
      expect(outcome).toEqual({ kind: 'changed' });
      const update = calls.find((call) => call.sql.startsWith('UPDATE incidents'));
      expect(update?.sql).toMatch(/SET status = /);
      expect(update?.sql).not.toMatch(/acked_by/);
      expect(update?.sql.includes('acked_at =')).toBe(ackOnResolve === 'set_resolved_at');
      const events = calls.find((call) => call.sql.startsWith('INSERT INTO incident_events'));
      expect(events?.values).toEqual([ORG, INCIDENT, EVENT, 'resolved', TOKEN, expect.any(String)]);
    });
  }
});
