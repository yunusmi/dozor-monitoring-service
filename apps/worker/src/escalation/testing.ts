// Test support of the escalation unit tests (no product code imports it): a scripted Query that records every statement, and the rows
// of an incident and of a policy copy as the database returns them.
import type { Row } from '@dozor/database/client';
import type { PolicySnapshot } from '@dozor/core/oncall';
import type { Query } from '../incidents/store.ts';

export interface Call {
  readonly sql: string;
  readonly values: readonly unknown[];
}

/** Answers a statement with the rows of the first handler whose pattern matches it; an unmatched statement throws (a test sees it). */
export function scriptedQuery(handlers: readonly (readonly [RegExp, (values: readonly unknown[]) => Row[]])[]): {
  readonly query: Query;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const query: Query = (sql, values = []) => {
    calls.push({ sql, values });
    const found = handlers.find(([pattern]) => pattern.test(sql));
    if (found === undefined) return Promise.reject(new Error(`unexpected statement: ${sql.slice(0, 80)}`));
    return Promise.resolve(found[1](values));
  };
  return { query, calls };
}

export const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
export const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
export const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
export const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
export const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
export const USER_A = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa1';
export const USER_B = '0190a1b2-c3d4-7e5f-8a9b-00000000aaa2';
export const CHANNEL = '0190a1b2-c3d4-7e5f-8a9b-00000000cc01';
export const T0 = Date.UTC(2026, 11, 5, 10, 0, 0);
export const MIN = 60_000;

/** Three levels, 5 minutes apart: a user, another user, a channel; no repeat. */
export const COPY: PolicySnapshot = {
  policyId: 'p-1',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: [
    { delayMin: 5, targets: [{ type: 'user', userId: USER_A }] },
    { delayMin: 5, targets: [{ type: 'user', userId: USER_B }] },
    { delayMin: 0, targets: [{ type: 'channel', channelId: CHANNEL }] },
  ],
};

/** An incident row as the driver returns it (dates as Date), told at T0 (step 0 sent), its timer at T0 + 5 min. */
export function incidentRow(over: Readonly<Record<string, unknown>> = {}): Row {
  return {
    id: INCIDENT,
    kind: 'check',
    env_id: ENV,
    root_check_id: CHECK,
    root_service_id: SERVICE,
    agent_id: null,
    severity: 'critical',
    status: 'triggered',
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
    escalate_at: new Date(T0 + 5 * MIN),
    escalation_waits: null,
    maintenance: false,
    grouped_into: null,
    opened_round_at: new Date(T0 - 30_000),
    closed_round_at: null,
    escalation_policy_snapshot: COPY,
    ...over,
  };
}
