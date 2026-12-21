// The agent offline sweep against the slot database: an agent left "online" by an API process that died is judged offline with one
// incident per environment and no_data results; the agent row lock and the status read under it make the API and the sweep (or two
// sweeps) open the incidents once; a fresh or never seen agent is left alone; an agent removed between selection and judgement is skipped.
// last_seen_at is set relative to the database clock (the sweep's clock), so the cases do not depend on the clock of the test process.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { type TenantOptions, type TenantScope, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, DATABASE, type System, systemDatabase } from '../integration/support.ts';
import { describeError, silentLogger } from '../logger.ts';
import { agentLocation, FIRST_KEY } from './offline.ts';
import { AgentOfflineSweep } from './sweep.ts';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
/** No agent of the slot is left online: a tick sees only the agents of its own test. */
async function offlineAll(): Promise<void> {
  await system.system(async ({ query }) => query("UPDATE agents SET status = 'offline' WHERE status = 'online'"));
}
afterAll(async () => {
  // the agents this file leaves online (fresh, never seen, stuck) are not judged by the agent sweep of a later file (T-278)
  await offlineAll();
  await app.close();
  await system.close();
});
// Agents of earlier tests (or runs) must not be selected by a tick of this one.
beforeEach(offlineAll);

const sweep = (): AgentOfflineSweep => new AgentOfflineSweep({ app, system, logger: silentLogger });

/** A company whose two checks run on a new agent; the agent serves both environments (the second has its service disabled). */
async function companyWithAgent(silentS: number | null): Promise<{ c: Company; agentId: string }> {
  const agentId = uuidv7();
  // the checks reference the agent (trigger checks_agent_refs), so they are inserted after it
  const company = await createCompany(app, 0);
  const c: Company = { ...company, checkIds: [uuidv7(), uuidv7()] };
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO agents (org_id, id, name, token_hash, env_ids, last_seen_at, status)
       VALUES ($1, $2, 'office', $3, $4::uuid[], CASE WHEN $5::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => $5::float8) END, 'online')`,
      [c.orgId, agentId, randomBytes(32), [c.envId, c.disabledEnvId], silentS],
    );
    for (const checkId of c.checkIds) {
      await query(
        `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, 'http', $4, 30, 2000, $5)`,
        [c.orgId, checkId, c.serviceId, JSON.stringify({ method: 'GET', path: '/health' }), [agentLocation(agentId)]],
      );
    }
  });
  return { c, agentId };
}

const agentStatus = (c: Company, agentId: string) =>
  app.tenant(c.orgId, async ({ query }) => (await query('SELECT status FROM agents WHERE org_id = $1 AND id = $2', [c.orgId, agentId]))[0]?.['status']);

const incidentsOf = (c: Company) =>
  app.tenant(c.orgId, async ({ query }) =>
    query(
      `SELECT id, number, kind, env_id, agent_id, severity, status, policy_id, escalation_policy_snapshot->>'policyId' AS copy
         FROM incidents WHERE org_id = $1 ORDER BY number`,
      [c.orgId],
    ),
  );

const countOf = (c: Company, sql: string) =>
  app.tenant(c.orgId, async ({ query }) => Number((await query(sql, [c.orgId]))[0]?.['n']));

/** The realtime outbox rows of the company (T-287): the payloads, oldest first. */
const realtimeOf = (c: Company) =>
  app.tenant(c.orgId, async ({ query }) =>
    (await query("SELECT payload FROM outbox WHERE org_id = $1 AND kind = 'realtime' ORDER BY id", [c.orgId])).map((row) => row['payload']),
  );

/** The types of the realtime events of the company, oldest first. */
const types = async (c: Company): Promise<unknown[]> => (await realtimeOf(c)).map((p) => (p as { event: { type: unknown } }).event.type);

type Work<T> =(scope: TenantScope<Record<string, never>>) => Promise<T>;

/** The app database whose tenant scopes run the whole work and then roll back (a judgement that never commits). */
function rollingBack(inner: App): App {
  function tenant<T>(orgId: string, fn: Work<T>): Promise<T>;
  function tenant<T>(orgId: string, options: TenantOptions, fn: Work<T>): Promise<T>;
  function tenant<T>(orgId: string, second: TenantOptions | Work<T>, third?: Work<T>): Promise<T> {
    const fn = typeof second === 'function' ? second : third;
    const options = typeof second === 'function' ? {} : second;
    if (fn === undefined) throw new TypeError('no work given');
    return inner.tenant(orgId, options, async (scope) => {
      await fn(scope);
      throw new Error('rolled back after the judgement');
    });
  }
  return { ...inner, tenant };
}

/** The event the API sends for an offline agent (apps/api agents/module.ts AGENT_STATUS), as a realtime payload. */
const offlinePayload = (c: Company, agentId: string, at: string) => ({
  v: 1,
  event: { type: 'agent.status', org_id: c.orgId, env_id: null, at, data: { agent_id: agentId, status: 'offline' } },
});

/** T-378: the incident.opened payload of an agent incident (its environment, its number, the judgement time). */
const openedPayload = (c: Company, incident: Record<string, unknown>, at: string) => ({
  v: 1,
  event: {
    type: 'incident.opened',
    org_id: c.orgId,
    env_id: incident['env_id'],
    at,
    data: { incident_id: incident['id'], number: incident['number'], status: 'triggered', severity: 'warning' },
  },
});

const noDataOf = (c: Company) =>
  app.tenant(c.orgId, async ({ query }) =>
    query("SELECT check_id, env_id, location, round_at, error FROM check_results_of_org WHERE org_id = $1 AND outcome = 'no_data' ORDER BY check_id", [c.orgId]),
  );

/** The API's markOffline as far as the race is concerned: the agent row locked first, its status re-read, offline, one incident per environment. */
async function apiMarkOffline(query: (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>, c: Company, agentId: string): Promise<void> {
  const [row] = await query('SELECT status FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [c.orgId, agentId]);
  if (row?.['status'] !== 'online') return;
  await query("UPDATE agents SET status = 'offline' WHERE org_id = $1 AND id = $2", [c.orgId, agentId]);
  for (const envId of [c.envId, c.disabledEnvId]) {
    await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [c.orgId]);
    await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, agent_id, severity, status, title, started_at, last_alert_at, escalation_policy_snapshot)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'agent_offline', $3, $4, 'warning', 'triggered',
         'Agent unavailable', now(), now(), '{}'::jsonb)`,
      [c.orgId, uuidv7(), envId, agentId],
    );
  }
}

describe('AgentOfflineSweep', () => {
  it('judges an agent left online by a crashed API process: offline, one incident per environment, no_data per check', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const s = sweep();
    // the database clock around the tick: the stamped decision instant `at` (T-212) is the database time of the sweep, inside this window
    const clock = async (): Promise<number> =>
      app.tenant(c.orgId, async ({ query }) => ((await query('SELECT clock_timestamp() AS t'))[0]?.['t'] as Date).getTime());
    const dbBefore = await clock();
    expect(await s.tick()).toEqual({ selected: 1, offline: 1, opened: 2, skipped: 0, failed: 0 });
    const dbAfter = await clock();

    expect(await agentStatus(c, agentId)).toBe('offline');
    const incidents = await incidentsOf(c);
    // in the order of the agent's environments; severity warning and the copy of the admins are the interim answers of Q-94
    expect(incidents.map((i) => [i['number'], i['kind'], i['env_id'], i['agent_id'], i['severity'], i['status'], i['policy_id'], i['copy']])).toEqual([
      [1, 'agent_offline', c.envId, agentId, 'warning', 'triggered', null, 'admins'],
      [2, 'agent_offline', c.disabledEnvId, agentId, 'warning', 'triggered', null, 'admins'],
    ]);
    // opened + notified per incident, one step-0 message per incident
    expect(await countOf(c, 'SELECT count(*)::int AS n FROM incident_events WHERE org_id = $1')).toBe(4);
    const outbox = await app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE org_id = $1 AND kind = 'notify'", [c.orgId]));
    const payloads = outbox.map((row) => row['payload'] as Record<string, unknown>);
    expect(payloads).toEqual(
      expect.arrayContaining(
        incidents.map((i) => ({ v: 1, source: 'incident', incidentId: i['id'], envId: i['env_id'], severity: 'warning', reason: 'opened', audience: 'step0', planBase: 0, at: expect.any(Number) as unknown })),
      ),
    );
    expect(outbox).toHaveLength(2);
    for (const payload of payloads) {
      const at = payload['at'];
      expect(Number.isInteger(at)).toBe(true);
      expect(at as number).toBeGreaterThanOrEqual(dbBefore);
      expect(at as number).toBeLessThanOrEqual(dbAfter);
    }
    // only the enabled environment has the checks of the agent
    expect(await noDataOf(c)).toEqual(
      [...c.checkIds].sort().map((checkId) => ({ check_id: checkId, env_id: c.envId, location: agentLocation(agentId), round_at: null, error: 'agent_offline' })),
    );
    // T-287: exactly one agent.status offline event for the panel, the API's shape, at the judgement time as stored in the incidents
    const startedAt = await app.tenant(c.orgId, async ({ query }) => query('SELECT started_at FROM incidents WHERE org_id = $1', [c.orgId]));
    const started = [...new Set(startedAt.map((row) => (row['started_at'] instanceof Date ? row['started_at'].toISOString() : 'not a time')))];
    expect(started).toHaveLength(1);
    // T-378: and one incident.opened per incident, in ITS environment (never company-wide), written with the insert, before it
    const at = started[0] ?? '';
    expect(await realtimeOf(c)).toEqual([...incidents.map((i) => openedPayload(c, i, at)), offlinePayload(c, agentId, at)]);

    // judged once: the next tick does not select it, a direct judgement finds it offline
    expect(await s.tick()).toEqual({ selected: 0, offline: 0, opened: 0, skipped: 0, failed: 0 });
    expect(await s.judge({ orgId: c.orgId, id: agentId })).toEqual({ status: 'skipped', reason: 'not_online' });
    expect(await incidentsOf(c)).toHaveLength(2);
    // no second event for a judgement that changed nothing
    expect(await realtimeOf(c)).toHaveLength(3);
  });

  it('a judgement that rolls back leaves no event (T-287: the event exists only if the judgement commits)', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const errors: string[] = [];
    const logger = { ...silentLogger, error: (event: string) => void errors.push(event) };
    expect(await new AgentOfflineSweep({ app: rollingBack(app), system, logger }).judgeLogged({ orgId: c.orgId, id: agentId })).toBe('failed');
    expect(errors).toEqual(['agent.offline_failed']);
    expect(await agentStatus(c, agentId)).toBe('online');
    expect(await realtimeOf(c)).toEqual([]);
    // judged again for real: one agent event and one incident.opened per incident (T-378)
    expect(await sweep().judge({ orgId: c.orgId, id: agentId })).toMatchObject({ status: 'offline' });
    expect(await types(c)).toEqual(['incident.opened', 'incident.opened', 'agent.status']);
  });

  it('opens none in an environment whose agent incident is still open', async () => {
    const { c, agentId } = await companyWithAgent(100);
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, agent_id, severity, status, title, started_at, escalation_policy_snapshot)
         VALUES ($1, $2, 1, 'agent_offline', $3, $4, 'warning', 'triggered', 'Agent unavailable', now(), '{}'::jsonb)`,
        [c.orgId, uuidv7(), c.envId, agentId],
      );
    });
    expect(await sweep().tick()).toMatchObject({ selected: 1, offline: 1, opened: 1, failed: 0 });
    const incidents = await incidentsOf(c);
    expect(incidents.map((i) => [i['number'], i['env_id']])).toEqual([
      [1, c.envId],
      [2, c.disabledEnvId],
    ]);
    // T-378: only the opening is announced, in its environment, with its number
    const opened = (await realtimeOf(c)).filter((p) => (p as { event: { type: string } }).event.type === 'incident.opened');
    expect(opened).toEqual([expect.objectContaining({ event: expect.objectContaining({ env_id: c.disabledEnvId, data: expect.objectContaining({ number: 2 }) as unknown }) as unknown })]);
  });

  it('leaves fresh and never seen agents alone, including one the API would judge already (inside the grace)', async () => {
    const fresh = await companyWithAgent(5);
    const inGrace = await companyWithAgent(70);
    const never = await companyWithAgent(null);
    expect(await sweep().tick()).toEqual({ selected: 0, offline: 0, opened: 0, skipped: 0, failed: 0 });
    for (const { c, agentId } of [fresh, inGrace, never]) {
      expect(await agentStatus(c, agentId)).toBe('online');
      expect(await incidentsOf(c)).toEqual([]);
      expect(await noDataOf(c)).toEqual([]);
    }
    // judged directly (a selection that raced a fresh frame) it is fresh under the lock
    expect(await sweep().judge({ orgId: fresh.c.orgId, id: fresh.agentId })).toEqual({ status: 'skipped', reason: 'fresh' });
    // silent 70 s: core alone would call it offline (> 60 s); the re-check under the lock keeps it for the API (inside the grace)
    expect(await sweep().judge({ orgId: inGrace.c.orgId, id: inGrace.agentId })).toEqual({ status: 'skipped', reason: 'fresh' });
    expect(await agentStatus(inGrace.c, inGrace.agentId)).toBe('online');
    expect(await incidentsOf(inGrace.c)).toEqual([]);
  });

  it('leaves an agent that reconnected between the selection and the judgement alone', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const s = sweep();
    expect(await s.select(FIRST_KEY, 100)).toEqual([{ orgId: c.orgId, id: agentId }]);
    // the API's connected(): online, seen now (status was online already; the time is what changed)
    await app.tenant(c.orgId, async ({ query }) =>
      query("UPDATE agents SET status = 'online', last_seen_at = now() WHERE org_id = $1 AND id = $2", [c.orgId, agentId]),
    );
    expect(await s.judge({ orgId: c.orgId, id: agentId })).toEqual({ status: 'skipped', reason: 'fresh' });
    expect(await agentStatus(c, agentId)).toBe('online');
    expect(await incidentsOf(c)).toEqual([]);
    expect(await noDataOf(c)).toEqual([]);
  });

  it('opens nothing more when the API judges while the sweep waits for the agent row', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const s = sweep();
    const selected = await s.select(FIRST_KEY, 100);
    expect(selected).toEqual([{ orgId: c.orgId, id: agentId }]);
    const agent = selected[0];
    if (agent === undefined) throw new Error('not selected');

    let settled = false;
    const judging = await app.tenant(c.orgId, async ({ query }) => {
      await query('SELECT 1 FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [c.orgId, agentId]);
      const pending = s.judge(agent);
      const mark = (): void => {
        settled = true;
      };
      void pending.then(mark, mark);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // the sweep is waiting for the lock this API transaction holds
      expect(settled).toBe(false);
      await apiMarkOffline(query, c, agentId);
      return { pending };
    });
    expect(await judging.pending).toEqual({ status: 'skipped', reason: 'not_online' });

    const incidents = await incidentsOf(c);
    expect(incidents.map((i) => i['env_id']).sort()).toEqual([c.envId, c.disabledEnvId].sort());
    expect(await noDataOf(c)).toEqual([]);
    expect(await agentStatus(c, agentId)).toBe('offline');
    // the API judged and publishes its own event; the sweep that came second writes none
    expect(await realtimeOf(c)).toEqual([]);
  });

  it('the API finds nothing to do after the sweep, and two sweeps judging at once open the incidents once', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const key = { orgId: c.orgId, id: agentId };
    const outcomes = await Promise.all([sweep().judge(key), sweep().judge(key)]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { status: 'offline', opened: 2, noData: 2 },
        { status: 'skipped', reason: 'not_online' },
      ]),
    );
    await app.tenant(c.orgId, async ({ query }) => apiMarkOffline(query, c, agentId));
    expect(await incidentsOf(c)).toHaveLength(2);
    expect(await noDataOf(c)).toHaveLength(2);
    // one judgement, its events once (the sweep that found it offline already writes none)
    expect(await types(c)).toEqual(['incident.opened', 'incident.opened', 'agent.status']);
  });

  it('skips an agent removed between the selection and the judgement', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const s = sweep();
    const [agent] = await s.select(FIRST_KEY, 100);
    expect(agent).toEqual({ orgId: c.orgId, id: agentId });
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM agents WHERE org_id = $1 AND id = $2', [c.orgId, agentId]));
    if (agent === undefined) throw new Error('not selected');
    expect(await s.judge(agent)).toEqual({ status: 'skipped', reason: 'gone' });
    expect(await incidentsOf(c)).toEqual([]);
    expect(await noDataOf(c)).toEqual([]);
  });

  it('walks every page in one tick and goes on after an agent that fails', async () => {
    // created first, so it is the first key: a transaction stuck on its row makes its judgement time out
    const stuck = await companyWithAgent(100);
    const a = await companyWithAgent(100);
    const b = await companyWithAgent(100);
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = app.tenant(stuck.c.orgId, async ({ query }) => {
      await query('SELECT 1 FROM agents WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [stuck.c.orgId, stuck.agentId]);
      locked();
      await released;
    });
    await isLocked;
    // event:code, so a failure of another kind (or of another agent) says what it was
    const errors: string[] = [];
    const logger = { ...silentLogger, error: (event: string, error: unknown) => void errors.push(`${event}:${String(describeError(error)['code'])}`) };
    // Long enough for a judgement on a loaded machine (1 s timed out the free agents too, T-278); the stuck one waits it out.
    const report = await new AgentOfflineSweep({ app, system, logger, pageSize: 1, scopeTimeoutMs: 5_000 }).tick().finally(release);
    await holder;
    expect(errors).toEqual(['agent.offline_failed:timeout']);
    expect(report).toEqual({ selected: 3, offline: 2, opened: 4, skipped: 0, failed: 1 });
    expect(await agentStatus(stuck.c, stuck.agentId)).toBe('online');
    expect(await incidentsOf(stuck.c)).toEqual([]);
    for (const { c, agentId } of [a, b]) {
      expect(await agentStatus(c, agentId)).toBe('offline');
      expect(await incidentsOf(c)).toHaveLength(2);
    }
  });
});

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

/** Waits until a statement of the worker's app pool waits for a lock (the judgement waits for the company row). */
async function waitForLockWait(): Promise<void> {
  const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'database', 'package.json'));
  const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}` });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'worker-it' AND datname = current_database()");
      if ((rows[0]?.n ?? 0) > 0) return;
      if (Date.now() > until) throw new Error('the judgement never waited for the company row');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

describe('archived environments (Q-65, T-238)', () => {
  const archive = (c: Company, envId: string) =>
    app.tenant(c.orgId, async ({ query }) => query('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, envId]));

  it('an archived environment of the agent gets no offline incident; the live one does, and the agent goes offline', async () => {
    const { c, agentId } = await companyWithAgent(100);
    await archive(c, c.disabledEnvId);
    expect(await sweep().tick()).toEqual({ selected: 1, offline: 1, opened: 1, skipped: 0, failed: 0 });
    expect(await agentStatus(c, agentId)).toBe('offline');
    expect((await incidentsOf(c)).map((i) => i['env_id'])).toEqual([c.envId]);
    expect(await countOf(c, "SELECT count(*)::int AS n FROM outbox WHERE org_id = $1 AND kind = 'notify'")).toBe(1);
  });

  it('an agent of archived environments only goes offline with no incident, no event and no page', async () => {
    const { c, agentId } = await companyWithAgent(100);
    await archive(c, c.disabledEnvId);
    await archive(c, c.envId);
    expect(await sweep().tick()).toEqual({ selected: 1, offline: 1, opened: 0, skipped: 0, failed: 0 });
    expect(await agentStatus(c, agentId)).toBe('offline');
    expect(await incidentsOf(c)).toEqual([]);
    expect(await countOf(c, 'SELECT count(*)::int AS n FROM incident_events WHERE org_id = $1')).toBe(0);
    expect(await countOf(c, "SELECT count(*)::int AS n FROM outbox WHERE org_id = $1 AND kind = 'notify'")).toBe(0);
  });

  it('a judgement that waited for the company row of an archive opens nothing in the environment archived meanwhile', async () => {
    const { c, agentId } = await companyWithAgent(100);
    const refused: string[] = [];
    const s = new AgentOfflineSweep({ app, system, logger: { ...silentLogger, info: (event, fields) => event === 'incident.open_refused' && refused.push(String(fields?.['envId'])) } });
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // The archive as the API does it: the company row first, then the environment; not committed until released.
    const side = app.tenant(c.orgId, async ({ query }) => {
      await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [c.orgId]);
      await query('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, c.envId]);
      held();
      await released;
    });
    await holding;
    const judged = s.judge({ orgId: c.orgId, id: agentId });
    try {
      // The judgement read both environments as live and now waits for the company row (the first opening).
      await waitForLockWait();
    } finally {
      release();
      await side;
    }
    expect(await judged).toMatchObject({ status: 'offline', opened: 1 });
    expect(refused).toEqual([c.envId]);
    expect((await incidentsOf(c)).map((i) => i['env_id'])).toEqual([c.disabledEnvId]);
    // opened + notified of the one incident only
    expect(await countOf(c, 'SELECT count(*)::int AS n FROM incident_events WHERE org_id = $1')).toBe(2);
    expect(await countOf(c, "SELECT count(*)::int AS n FROM outbox WHERE org_id = $1 AND kind = 'notify'")).toBe(1);
  });
});
