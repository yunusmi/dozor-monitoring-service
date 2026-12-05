import { AGENT_OFFLINE_AFTER_MS, type Incident } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import {
  agentLocation,
  agentRef,
  FIRST_KEY,
  judgeLocked,
  noDataResults,
  parseChecks,
  parseSelected,
  planOffline,
  SELECT_SQL,
  selectionValues,
  silentAfterMs,
} from './offline.ts';
import { INTERIM_AGENT_OFFLINE_PARAMS } from './params.ts';

const AGENT = '01900000-0000-7000-8000-00000000000a';
const ENV_A = '01900000-0000-7000-8000-0000000000e1';
const ENV_B = '01900000-0000-7000-8000-0000000000e2';
const CHECK = '01900000-0000-7000-8000-0000000000c1';
const SERVICE = '01900000-0000-7000-8000-0000000000f1';
const NEW_A = '01900000-0000-7000-8000-0000000000a1';
const NEW_B = '01900000-0000-7000-8000-0000000000b1';
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
// An arbitrary silence limit of these tests (not the production lostAfterMs + graceMs).
const SILENT_MS = 60_000;

const online = (lastSeenAt: number, envIds: unknown = [ENV_A, ENV_B]) => ({ status: 'online', last_seen_at: new Date(lastSeenAt), env_ids: envIds });

describe('selection', () => {
  it('judges after the threshold of the API plus the grace (about 100 s with the tick)', () => {
    expect(INTERIM_AGENT_OFFLINE_PARAMS.lostAfterMs).toBe(60_000);
    expect(silentAfterMs(INTERIM_AGENT_OFFLINE_PARAMS)).toBe(95_000);
    expect(silentAfterMs({ lostAfterMs: 60_000, graceMs: 0 })).toBe(60_000);
  });

  it('refuses parameters that would select every agent or none', () => {
    for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) expect(() => silentAfterMs({ lostAfterMs: bad, graceMs: 0 })).toThrow(RangeError);
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) expect(() => silentAfterMs({ lostAfterMs: 60_000, graceMs: bad })).toThrow(RangeError);
  });

  it('reads keys only, online and silent agents, a page after the key', () => {
    expect(SELECT_SQL).toMatch(/^SELECT org_id, id FROM agents/);
    expect(SELECT_SQL).toContain("status = 'online'");
    expect(SELECT_SQL).toContain('last_seen_at < statement_timestamp() - make_interval(secs => $1)');
    expect(SELECT_SQL).toContain('(org_id, id) > ($2::uuid, $3::uuid)');
    expect(selectionValues(75_000, FIRST_KEY, 100)).toEqual([75, FIRST_KEY.orgId, FIRST_KEY.id, 100]);
    expect(selectionValues(75_000, { orgId: 'o', id: 'a' }, 1)).toEqual([75, 'o', 'a', 1]);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => selectionValues(75_000, FIRST_KEY, bad)).toThrow(RangeError);
  });

  it('parses selected keys and refuses a malformed row', () => {
    expect(parseSelected([{ org_id: 'o1', id: 'a1' }])).toEqual([{ orgId: 'o1', id: 'a1' }]);
    expect(parseSelected([])).toEqual([]);
    expect(() => parseSelected([{ org_id: 'o1' }])).toThrow();
    expect(() => parseSelected([{ org_id: 'o1', id: 5 }])).toThrow();
    expect(() => parseSelected([{ org_id: '', id: 'a1' }])).toThrow();
  });
});

describe('judgeLocked', () => {
  it('skips an agent that is gone, offline already or never seen', () => {
    expect(judgeLocked(undefined, T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'gone' });
    expect(judgeLocked({ ...online(T0 - 600_000), status: 'offline' }, T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'not_online' });
    expect(judgeLocked({ ...online(T0 - 600_000), status: 'weird' }, T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'not_online' });
    expect(judgeLocked({ status: 'online', last_seen_at: null, env_ids: [ENV_A] }, T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'never_seen' });
  });

  it('judges again under the lock: exactly at the threshold is fresh, a millisecond later is silent', () => {
    expect(judgeLocked(online(T0 - SILENT_MS), T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'fresh' });
    // seen meanwhile (the API wrote a newer last_seen_at before the lock was granted)
    expect(judgeLocked(online(T0 - 1_000), T0, SILENT_MS)).toEqual({ kind: 'skip', reason: 'fresh' });
    expect(judgeLocked(online(T0 - SILENT_MS - 1), T0, SILENT_MS)).toEqual({ kind: 'judge', lastSeenAt: T0 - SILENT_MS - 1, envIds: [ENV_A, ENV_B] });
  });

  it('throws on a broken clock or a broken column instead of guessing', () => {
    expect(() => judgeLocked(online(T0 - 600_000), Number.NaN, SILENT_MS)).toThrow(RangeError);
    expect(() => judgeLocked({ status: 'online', last_seen_at: 'yesterday', env_ids: [ENV_A] }, T0, SILENT_MS)).toThrow(RangeError);
    expect(() => judgeLocked({ status: 'online', last_seen_at: new Date(Number.NaN), env_ids: [ENV_A] }, T0, SILENT_MS)).toThrow(RangeError);
    for (const envIds of [null, [], [ENV_A, 7], [''], 'not a list']) expect(() => judgeLocked(online(T0 - 600_000, envIds), T0, SILENT_MS)).toThrow(RangeError);
  });
});

describe('the offline decision', () => {
  const checks = parseChecks([{ id: CHECK, service_id: SERVICE, env_id: ENV_A }]);
  const agent = agentRef(AGENT, T0 - 90_000, [ENV_A, ENV_B], checks);
  const ids = new Map([
    [ENV_A, NEW_A],
    [ENV_B, NEW_B],
  ]);
  const input = { at: T0, agent, openIncidents: [], maintenanceWindows: [], newIncidentIds: ids, escalation: { kind: 'none' as const }, params: INTERIM_AGENT_OFFLINE_PARAMS };

  it('builds the agent with every environment and the services of its checks there', () => {
    expect(agent).toEqual({ id: AGENT, lastSeenAt: T0 - 90_000, environments: [{ envId: ENV_A, serviceIds: [SERVICE] }, { envId: ENV_B, serviceIds: [] }], checkIds: [CHECK] });
    expect(() => parseChecks([{ id: CHECK, service_id: SERVICE }])).toThrow();
  });

  it('opens one warning incident per environment (Q-94 interim), notified at step 0', () => {
    const plan = planOffline(input);
    if (plan.status !== 'offline') throw new Error('expected offline');
    const opened = plan.envs.flatMap((env) => (env.action === 'open' ? [env] : []));
    expect(opened.map((env) => [env.envId, env.incident.id, env.incident.severity, env.incident.kind, env.incident.agentId, env.notify])).toEqual([
      [ENV_A, NEW_A, 'warning', 'agent_offline', AGENT, true],
      [ENV_B, NEW_B, 'warning', 'agent_offline', AGENT, true],
    ]);
    expect(plan.noDataCheckIds).toEqual([CHECK]);
  });

  it('opens none where an incident of the agent is open already', () => {
    const open: Incident = {
      id: '01900000-0000-7000-8000-0000000000d1',
      kind: 'agent_offline',
      envId: ENV_A,
      rootCheckId: null,
      rootServiceId: null,
      agentId: AGENT,
      severity: 'warning',
      status: 'triggered',
      startedAt: T0 - 10_000,
      ackedAt: null,
      ackedBy: null,
      resolvedAt: null,
      escalated: false,
      escalationLevel: 0,
      planBase: 0,
      lastNotifiedAt: T0 - 10_000,
      lastStepAt: T0 - 10_000,
      lastAlertAt: T0 - 10_000,
      escalateAt: null,
      escalationWaits: null,
      maintenance: false,
      groupedInto: null,
      openedRoundAt: null,
      closedRoundAt: null,
    };
    const plan = planOffline({ ...input, openIncidents: [open] });
    if (plan.status !== 'offline') throw new Error('expected offline');
    expect(plan.envs.map((env) => [env.envId, env.action])).toEqual([
      [ENV_A, 'none'],
      [ENV_B, 'open'],
    ]);
  });

  it('is online for core at 60 s and refuses broken input', () => {
    expect(planOffline({ ...input, agent: { ...agent, lastSeenAt: T0 - AGENT_OFFLINE_AFTER_MS } })).toEqual({ status: 'online' });
    expect(() => planOffline({ ...input, at: Number.NaN })).toThrow(/agent offline input refused by core: at/);
    expect(() => planOffline({ ...input, newIncidentIds: new Map([[ENV_A, NEW_A]]) })).toThrow(/newIncidentIds/);
  });

  it('writes one no_data result per check and environment, outside any round', () => {
    const rows = noDataResults(AGENT, [...checks, { checkId: CHECK, serviceId: SERVICE, envId: ENV_B }], T0);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      time: new Date(T0),
      checkId: CHECK,
      envId: ENV_A,
      location: agentLocation(AGENT),
      roundAt: null,
      outcome: 'no_data',
      latencyMs: null,
      status: null,
      error: 'agent_offline',
      payload: { v: 1, outcome: 'no_data', judges_target: false, subject: 'agent', code: 'agent_offline' },
    });
    expect(rows[1]?.envId).toBe(ENV_B);
    expect(agentLocation(AGENT)).toBe(`agent:${AGENT}`);
    expect(noDataResults(AGENT, [], T0)).toEqual([]);
  });
});
