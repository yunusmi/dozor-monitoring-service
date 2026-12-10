// The writer of agent results on the slot database (T-215): the engine in the result's transaction (an agent failure opens an incident
// like a cloud one), de-duplication on (check, env, agent, at) also for copies written at once, a second run of a round kept outside
// it, and the company checked against the agent row (a message cannot write into another company).
import { randomBytes } from 'node:crypto';
import { DbError, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase } from '../integration/support.ts';
import { isConnectionLost } from '../jobs/agent-consumer.ts';
import type { AgentResult } from '../jobs/agent-result.ts';
import { silentLogger } from '../logger.ts';
import { gridAtOrBefore } from '../schedule/slots.ts';
import { AgentResultWriter } from './agent-writer.ts';

const INTERVAL_MS = 30_000;

let app: App;
let system: System;
let clock = 0;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await removeAllChecks(app, system);
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
  clock = 0;
});

const q = async (c: Pick<Company, 'orgId'>, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

/** A company whose one check runs only from its agent (min_locations 1, flap 2 of 3), and the agent. */
async function agentCompany(): Promise<{ c: Company; agentId: string; checkId: string }> {
  const c = await createCompany(app, 1, ['fra']);
  const agentId = uuidv7();
  const checkId = c.checkIds[0] ?? '';
  await q(c, "INSERT INTO agents (org_id, id, name, token_hash, env_ids, status) VALUES ($1, $2, 'office', $3, $4, 'online')", [c.orgId, agentId, randomBytes(32), [c.envId]]);
  await q(c, 'UPDATE checks SET run_from = $2, min_locations = 1 WHERE org_id = $1', [c.orgId, [`agent:${agentId}`]]);
  return { c, agentId, checkId };
}

function writer(): AgentResultWriter {
  return new AgentResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });
}

/** The start of round `n` of the check's grid, an hour ago. */
function roundStart(checkId: string, n: number): number {
  return gridAtOrBefore(checkId, INTERVAL_MS / 1000, Date.now() - 3_600_000) + n * INTERVAL_MS;
}

function message(c: Company, agentId: string, checkId: string, at: number, outcome: AgentResult['outcome'] = 'fail'): AgentResult {
  clock = Math.max(clock, at + 1_000);
  return {
    v: 1,
    org_id: c.orgId,
    agent_id: agentId,
    check_id: checkId,
    env_id: c.envId,
    at,
    received_at: at + 50,
    outcome,
    latency_ms: 12,
    status: null,
    error: outcome === 'ok' ? null : 'connection refused',
    payload: { v: 1, outcome, judges_target: outcome !== 'no_data' },
  };
}

/** The check.result realtime events of the company (T-287), oldest first. */
const realtimeOf = async (c: Pick<Company, 'orgId'>): Promise<unknown[]> =>
  (await q(c, "SELECT payload FROM outbox WHERE kind = 'realtime' ORDER BY id")).map((r) => r['payload']);

/** The realtime payload of an agent's check.result as the writer stores it. */
const resultEvent = (c: Company, agentId: string, checkId: string, at: number) => ({
  v: 1,
  event: {
    type: 'check.result',
    org_id: c.orgId,
    env_id: c.envId,
    at: new Date(at).toISOString(),
    data: { check_id: checkId, location: `agent:${agentId}`, ok: false, latency_ms: 12, status: null },
  },
});

const stored = (c: Company, checkId: string) =>
  q(c, 'SELECT time, location, round_at, outcome, error FROM check_results_of_org WHERE check_id = $1 ORDER BY time', [checkId]);

describe('agent results in the worker', () => {
  it('a failing agent result opens an incident like a cloud result: flap_n of flap_m rounds, notified, closed by an ok round', async () => {
    const { c, agentId, checkId } = await agentCompany();
    const w = writer();
    expect(await w.write(message(c, agentId, checkId, roundStart(checkId, 0) + 100))).toBe('written');
    expect(await q(c, 'SELECT 1 FROM incidents')).toHaveLength(0);
    expect(await w.write(message(c, agentId, checkId, roundStart(checkId, 1) + 100))).toBe('written');
    const [opened] = await q(c, 'SELECT id, status, root_check_id FROM incidents');
    expect(opened).toMatchObject({ status: 'triggered', root_check_id: checkId });
    const notify = await q(c, "SELECT payload FROM outbox WHERE kind = 'notify' AND payload->>'incidentId' = $1", [opened?.['id']]);
    expect(notify.map((r) => (r['payload'] as Record<string, unknown>)['reason'])).toEqual(['opened']);
    expect(await w.write(message(c, agentId, checkId, roundStart(checkId, 2) + 100, 'ok'))).toBe('written');
    expect((await q(c, 'SELECT status FROM incidents')).map((r) => r['status'])).toEqual(['resolved']);
    const rows = await stored(c, checkId);
    expect(rows.map((r) => [r['location'], r['outcome'], (r['round_at'] as Date).getTime()])).toEqual([
      [`agent:${agentId}`, 'fail', roundStart(checkId, 0)],
      [`agent:${agentId}`, 'fail', roundStart(checkId, 1)],
      [`agent:${agentId}`, 'ok', roundStart(checkId, 2)],
    ]);
  });

  it('a redelivered result is stored once, also when the copies are written at once; another run of the round is kept outside it', async () => {
    const { c, agentId, checkId } = await agentCompany();
    const at = roundStart(checkId, 0) + 100;
    const w = writer();
    const copies = await Promise.all([1, 2, 3, 4].map(() => writer().write(message(c, agentId, checkId, at))));
    expect(copies.filter((o) => o === 'written')).toHaveLength(1);
    expect(copies.filter((o) => o === 'duplicate')).toHaveLength(3);
    expect(await w.write(message(c, agentId, checkId, at + 5_000))).toBe('extra_run');
    expect(await w.write(message(c, agentId, checkId, at + 5_000))).toBe('duplicate');
    const rows = await stored(c, checkId);
    expect(rows.map((r) => [(r['time'] as Date).getTime(), r['round_at'] === null])).toEqual([
      [at, false],
      [at + 5_000, true],
    ]);
    expect(await q(c, 'SELECT 1 FROM check_rounds WHERE check_id = $1', [checkId])).toHaveLength(1);
    // T-287: one check.result event per stored row, the written one and the extra run (stored with round_at NULL), at the stored times
    // and the agent's location; the duplicates wrote none
    expect(await realtimeOf(c)).toEqual([resultEvent(c, agentId, checkId, at), resultEvent(c, agentId, checkId, at + 5_000)]);
  });

  it('the company is checked against the agent row: a message naming another company, its agent or its check stores nothing', async () => {
    const a = await agentCompany();
    const b = await agentCompany();
    const w = writer();
    const at = roundStart(a.checkId, 0) + 100;
    // the agent and check of A under the company of B
    expect(await w.write({ ...message(a.c, a.agentId, a.checkId, at), org_id: b.c.orgId })).toBe('not_assigned');
    // the check of B by the agent of A, in A's company and in B's
    expect(await w.write(message(a.c, a.agentId, b.checkId, at))).toBe('not_assigned');
    expect(await w.write({ ...message(b.c, a.agentId, b.checkId, at) })).toBe('not_assigned');
    // the agent of B on the check of A in A's company (the check does not run from it)
    expect(await w.write(message(a.c, b.agentId, a.checkId, at))).toBe('not_assigned');
    // an environment the agent does not serve
    expect(await w.write({ ...message(a.c, a.agentId, a.checkId, at), env_id: a.c.disabledEnvId })).toBe('not_assigned');
    expect(await stored(a.c, a.checkId)).toHaveLength(0);
    expect(await stored(b.c, b.checkId)).toHaveLength(0);
    expect(await q(a.c, 'SELECT 1 FROM check_due')).toHaveLength(0);
    expect(await q(b.c, 'SELECT 1 FROM check_due')).toHaveLength(0);
    // T-287: nothing stored, no realtime event in either company
    expect(await realtimeOf(a.c)).toEqual([]);
    expect(await realtimeOf(b.c)).toEqual([]);
    // a removed agent: its results are dropped
    await q(a.c, 'UPDATE checks SET run_from = $2 WHERE org_id = $1', [a.c.orgId, ['fra']]);
    await q(a.c, 'DELETE FROM agents WHERE id = $1', [a.agentId]);
    expect(await w.write(message(a.c, a.agentId, a.checkId, at))).toBe('not_assigned');
  });

  it('seeds the due row of a check the scheduler has not seen yet, on its grid', async () => {
    const { c, agentId, checkId } = await agentCompany();
    expect(await q(c, 'SELECT 1 FROM check_due')).toHaveLength(0);
    expect(await writer().write(message(c, agentId, checkId, roundStart(checkId, 0) + 100))).toBe('written');
    const [due] = await q(c, 'SELECT due_at FROM check_due WHERE check_id = $1', [checkId]);
    const dueAt = (due?.['due_at'] as Date).getTime();
    expect(gridAtOrBefore(checkId, INTERVAL_MS / 1000, dueAt)).toBe(dueAt);
  });

  it('a write slower than its scope against a live database fails as a timeout, and the database still answers the probe (review N1)', async () => {
    const { c, agentId, checkId } = await agentCompany();
    expect(await writer().write(message(c, agentId, checkId, roundStart(checkId, 0) + 100))).toBe('written');
    let locked: () => void = () => undefined;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // another transaction holds the due row of the check for longer than the writer's scope
    const holder = app.tenant(c.orgId, async ({ query }) => {
      await query('SELECT 1 FROM check_due WHERE check_id = $1 FOR UPDATE', [checkId]);
      locked();
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    });
    await lockTaken;
    const slow = new AgentResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock, scopeTimeoutMs: 1_000 });
    const error: unknown = await slow.write(message(c, agentId, checkId, roundStart(checkId, 1) + 100)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect((error as DbError).code).toBe('timeout');
    expect(isConnectionLost(error)).toBe(false);
    // the consumer's probe: the database answers, so this is an ordinary failure
    expect(await slow.answers(c.orgId)).toBe(true);
    await holder;
  });

  it('the same run is a duplicate also when the interval of the check changed between the copies (another round) (review M1)', async () => {
    const { c, agentId, checkId } = await agentCompany();
    // a time that falls into different rounds on the 30 s and the 60 s grid of the check
    let at = roundStart(checkId, 1) + 100;
    if (gridAtOrBefore(checkId, 60, at) === gridAtOrBefore(checkId, 30, at)) at = roundStart(checkId, 2) + 100;
    expect(gridAtOrBefore(checkId, 60, at)).not.toBe(gridAtOrBefore(checkId, 30, at));
    expect(await writer().write(message(c, agentId, checkId, at))).toBe('written');
    await q(c, 'UPDATE checks SET interval_s = 60 WHERE org_id = $1 AND id = $2', [c.orgId, checkId]);
    expect(await writer().write(message(c, agentId, checkId, at))).toBe('duplicate');
    expect(await stored(c, checkId)).toHaveLength(1);
  });

  it('an environment of the agent whose service is disabled there, or which is archived, stores nothing (review M6)', async () => {
    const { c, agentId, checkId } = await agentCompany();
    // the agent serves both environments; the service is disabled in the second (createCompany)
    await q(c, 'UPDATE agents SET env_ids = $2 WHERE org_id = $1', [c.orgId, [c.envId, c.disabledEnvId]]);
    const at = roundStart(checkId, 0) + 100;
    expect(await writer().write({ ...message(c, agentId, checkId, at), env_id: c.disabledEnvId })).toBe('not_assigned');
    await q(c, 'UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, c.envId]);
    expect(await writer().write(message(c, agentId, checkId, at))).toBe('not_assigned');
    expect(await stored(c, checkId)).toHaveLength(0);
    expect(await q(c, 'SELECT 1 FROM check_due')).toHaveLength(0);
  });
});
