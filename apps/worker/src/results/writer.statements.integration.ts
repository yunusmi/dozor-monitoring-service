// Round trips of one result (T-222): the writer and the engine run every statement of a result in one transaction, through the scope's
// `query`, and on the dev stand each one costs about 10 ms. A counting scope counts them per write, so a change that adds round trips to
// the hot path fails here, not only in the load test. The statements of the scope itself are not the writer's and are not counted:
// since T-255 two round trips (BEGIN with the context, the check of the context with COMMIT) and DISCARD ALL, which the writer does not
// wait for (five before; scope-round-trips.integration.ts of @dozor/database counts them). Before T-222: 11 and 16 per result in a
// round that opens nothing, 11 and 24 in a round that opens. T-287 adds the realtime events of a stored result: one INSERT (check.result) per stored result, and one more statement
// (the service state read) when the engine opened, changed or closed an incident; a duplicate or a deleted check writes none.
// T-379: +1 per opening (deploy candidates): the deploys an opening links with are read after the fence of its company row statement.
import type { TenantOptions, TenantScope } from '@dozor/database/client';
import { uuidv7 } from '@dozor/database/client';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase } from '../integration/support.ts';
import { ResultWriter, type WriteOutcome } from './writer.ts';

const CHECKS = 6;
const LOCATIONS = ['fra', 'hel'] as const;
type Location = (typeof LOCATIONS)[number];
const INTERVAL_MS = 30_000;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

type Scope = TenantScope<Record<string, never>>;

let app: App;
let system: System;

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
});

interface Counted {
  readonly db: App;
  /** Statements of each scope (one scope = one write), in the order the scopes ended. */
  readonly counts: number[];
  /** Rows of every decision context read (store.ts decisionContext, recognised by its ctx_part column), in order. */
  readonly contextRows: number[];
}

/** The app database whose tenant scopes count their statements. */
function counting(inner: App): Counted {
  const counts: number[] = [];
  const contextRows: number[] = [];
  function tenant<T>(orgId: string, fn: (scope: Scope) => Promise<T>): Promise<T>;
  function tenant<T>(orgId: string, options: TenantOptions, fn: (scope: Scope) => Promise<T>): Promise<T>;
  function tenant<T>(
    orgId: string,
    second: TenantOptions | ((scope: Scope) => Promise<T>),
    third?: (scope: Scope) => Promise<T>,
  ): Promise<T> {
    const options = typeof second === 'function' ? {} : second;
    const fn = typeof second === 'function' ? second : third;
    if (fn === undefined) throw new TypeError('no scope function');
    let n = 0;
    return inner
      .tenant(orgId, options, (scope) =>
        fn({
          ...scope,
          query: async (sql, values) => {
            n += 1;
            const rows = await scope.query(sql, values);
            if (sql.includes('ctx_part')) contextRows.push(rows.length);
            return rows;
          },
        }),
      )
      .finally(() => counts.push(n));
  }
  return { db: { ...inner, tenant }, counts, contextRows };
}

async function schedule(c: Company, checkIds: readonly string[] = c.checkIds): Promise<void> {
  await app.tenant(c.orgId, async ({ query }) => {
    for (const checkId of checkIds) {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
    }
  });
}

const jobOf = (c: Company, checkId: string, location: Location, slotAt: number): RunJob => ({
  v: 1,
  key: runKey(c.orgId, checkId, c.envId, location, slotAt),
  orgId: c.orgId,
  checkId,
  envId: c.envId,
  location,
  kind: 'http',
  slotAt,
  expiresAt: slotAt + INTERVAL_MS,
  timeoutMs: 2_000,
});

const q = (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, ({ query }) => query(sql, values));

describe('round trips of one result', () => {
  let base = 0;
  let clock = 0;
  let counted: Counted;
  let writer: ResultWriter;
  beforeEach(() => {
    base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
    clock = 0;
    counted = counting(app);
    writer = new ResultWriter(counted.db, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });
  });

  /** One result per check and location, one after another; the statements of each write and its outcome. */
  async function round(
    c: Company,
    checkIds: readonly string[],
    slotAt: number,
    results: Partial<Record<Location, RunResult>>,
  ): Promise<{ counts: number[]; outcomes: WriteOutcome[] }> {
    clock = Math.max(clock, slotAt + 1_000);
    counted.counts.length = 0;
    const outcomes: WriteOutcome[] = [];
    for (const checkId of checkIds) {
      for (const [location, result] of Object.entries(results) as [Location, RunResult][]) {
        outcomes.push(await writer.write(jobOf(c, checkId, location, slotAt), result, new Date(slotAt + 100)));
      }
    }
    return { counts: [...counted.counts], outcomes };
  }

  it('a round that opens nothing, a round that opens, a duplicate and a deleted check each take a fixed number of statements', async () => {
    const c = await createCompany(app, CHECKS, [...LOCATIONS]);
    await schedule(c);
    // A context that is not trivial: windows and confirmed edges of other services (they mute and group nothing of these checks).
    await app.tenant(c.orgId, async ({ query }) => {
      const others = Array.from({ length: 12 }, () => uuidv7());
      for (const [i, id] of others.entries()) {
        await query('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, id, `other-${i}`, 'http']);
      }
      for (const [i, id] of others.entries()) {
        const to = others[(i + 1) % others.length];
        await query("INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, 'manual', now())", [
          c.orgId,
          id,
          to,
        ]);
      }
      for (let i = 0; i < 40; i += 1) {
        await query(
          `INSERT INTO maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts)
           VALUES ($1, $2, $3, now() - interval '3 hours', now() + interval '1 hour', $4, '', true)`,
          [c.orgId, uuidv7(), `window ${i}`, [others[i % others.length]]],
        );
      }
    });

    // Round 0, first failure: the first result creates the round with the result (lock, store + round, settle: pending), the second
    // decides it (lock, store, settle, context, cursor + verdict). Nothing opens (flapping guard). Each also writes its check.result.
    const warm = await round(c, c.checkIds, base, { fra: fail, hel: fail });
    expect(warm.outcomes.every((o) => o === 'written')).toBe(true);
    expect(warm.counts).toEqual(c.checkIds.flatMap(() => [4, 6]));
    expect(await q(c, 'SELECT 1 FROM incidents')).toHaveLength(0);
    // T-287: one check.result realtime row per stored result, in its transaction; no service.state while no incident changed
    const realtime = async (): Promise<string[]> =>
      (await q(c, "SELECT payload->'event'->>'type' AS type FROM outbox WHERE kind = 'realtime' ORDER BY id")).map((r) => String(r['type']));
    expect(await realtime()).toEqual(c.checkIds.flatMap(() => ['check.result', 'check.result']));
    // The context is one row besides the open incidents (none yet), whatever the windows and the graph hold.
    expect(counted.contextRows).toEqual(c.checkIds.map(() => 1));

    // Round 1 confirms: the second result opens (lock, store, settle, context with the admins of the copy, cursor + verdict + company
    // lock + deploy fence, the deploy candidates (T-379), the opening with its events, alert, outbox and fedBy), then the state of the
    // service and the two realtime rows.
    counted.contextRows.length = 0;
    const outage = await round(c, c.checkIds, base + INTERVAL_MS, { fra: fail, hel: fail });
    expect(outage.outcomes.every((o) => o === 'written')).toBe(true);
    expect(outage.counts).toEqual(c.checkIds.flatMap(() => [4, 9]));
    // each opening adds the state of its service: critical/warning as the opened incident, in the environment of the result
    const states = await q(c, "SELECT payload->'event' AS event FROM outbox WHERE kind = 'realtime' AND payload->'event'->>'type' = 'service.state' ORDER BY id");
    expect(states).toHaveLength(c.checkIds.length);
    for (const row of states) expect(row['event']).toMatchObject({ org_id: c.orgId, env_id: c.envId, data: { service_id: c.serviceId } });
    expect(states.map((row) => (row['event'] as { data: { state: string } }).data.state).every((state) => state === 'warning' || state === 'critical')).toBe(true);
    // The k-th opening reads k - 1 open incidents and the one context row.
    expect(counted.contextRows).toEqual(c.checkIds.map((_, i) => i + 1));
    const rows = await app.tenant(c.orgId, async ({ query }) => ({
      incidents: await query('SELECT number, root_check_id FROM incidents ORDER BY number'),
      events: await query("SELECT 1 FROM incident_events WHERE type = 'opened'"),
      alerts: await query('SELECT incident_id, check_id, count FROM incident_alerts'),
      outbox: await query("SELECT payload FROM outbox WHERE kind = 'notify'"),
    }));
    expect(rows.incidents.map((i) => i['number'])).toEqual(c.checkIds.map((_, i) => i + 1));
    expect(new Set(rows.incidents.map((i) => i['root_check_id']))).toEqual(new Set(c.checkIds));
    expect(rows.events).toHaveLength(CHECKS);
    expect(rows.alerts).toHaveLength(CHECKS);
    expect(rows.outbox.filter((m) => (m['payload'] as Record<string, unknown>)['reason'] === 'opened')).toHaveLength(CHECKS);

    // A redelivered job: the lock and the duplicate test, nothing else.
    const [first] = c.checkIds;
    if (first === undefined) throw new Error('no check');
    counted.counts.length = 0;
    expect(await writer.write(jobOf(c, first, 'fra', base + INTERVAL_MS), fail, new Date(base + INTERVAL_MS + 100))).toBe('duplicate');
    expect(counted.counts).toEqual([2]);

    // A deleted check (no due row): the lock only.
    await q(c, 'DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, first]);
    counted.counts.length = 0;
    expect(await writer.write(jobOf(c, first, 'fra', base + 2 * INTERVAL_MS), fail, new Date(base + 2 * INTERVAL_MS + 100))).toBe('gone');
    expect(counted.counts).toEqual([1]);
  });

  it('a check that also runs from an agent reads the offline agents once, before its round is created', async () => {
    const agent = uuidv7();
    const c = await createCompany(app, 2, ['fra']);
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        "INSERT INTO agents (org_id, id, name, token_hash, env_ids, status) VALUES ($1, $2, 'office', $3, $4, 'online')",
        [c.orgId, agent, randomBytes(32), [c.envId]],
      );
      await query('UPDATE checks SET run_from = $2 WHERE org_id = $1', [c.orgId, ['fra', `agent:${agent}`]]);
    });
    await schedule(c);
    // The cloud result: lock, offline agents, store + round, settle (pending: the agent is expected and online), check.result.
    const first = await round(c, c.checkIds, base, { fra: fail });
    expect(first.outcomes).toEqual(['written', 'written']);
    expect(first.counts).toEqual([5, 5]);
    const rounds = await q(c, 'SELECT expected, verdict FROM check_rounds ORDER BY check_id');
    expect(rounds.map((r) => r['verdict'])).toEqual([null, null]);
    expect(rounds[0]?.['expected']).toEqual([
      { location: 'fra', source: 'cloud', offline: false },
      { location: `agent:${agent}`, source: 'agent', offline: false },
    ]);
  });

  it('a failing round that decides nothing still sends the repeat of the open root incident the check has an alert row in', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const gateway = c.checkIds[0];
    if (gateway === undefined) throw new Error('no check');
    // A database service with its own check opens the root incident.
    const dbService = uuidv7();
    const dbCheck = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, dbService, 'database', 'http']);
      await query('INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true)', [
        c.orgId,
        dbService,
        c.envId,
        'https://database.example.com',
      ]);
      await query(
        'INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [c.orgId, dbCheck, dbService, 'http', JSON.stringify({ method: 'GET', path: '/health' }), 30, 2_000, ['fra', 'hel']],
      );
    });
    await schedule(c, [dbCheck]);
    const slot = (n: number): number => base + n * INTERVAL_MS;
    for (const n of [0, 1]) await round(c, [dbCheck], slot(n), { fra: fail, hel: fail });
    const [root] = await q(c, 'SELECT id, root_check_id FROM incidents');
    expect(root?.['root_check_id']).toBe(dbCheck);
    // The gateway has an alert row in the root (as a grouped alert leaves it) but no dependency edge, and has never failed.
    await q(
      c,
      `INSERT INTO incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake)
       SELECT org_id, incident_id, $2, first_at, last_at, 1, wake FROM incident_alerts WHERE incident_id = $1 AND check_id = $3`,
      [root?.['id'], gateway, dbCheck],
    );
    // Ten minutes later its first failure: 1 of 2, the flapping guard holds, nothing to group into: the round decides nothing (outcome
    // none). Past the cooldown of the root (critical, 5 min), the failure the gateway feeds into it through its alert row sends the
    // repeat of the root: fedBy, here taken from the decision context.
    const before = await q(c, "SELECT payload FROM outbox WHERE kind = 'notify'");
    const failing = await round(c, [gateway], slot(20), { fra: fail, hel: fail });
    // The deciding result: lock, store, settle, context, cursor + verdict, then the repeat (its update, its events, its outbox row);
    // no separate fedBy read. The repeat is a change of an incident: the service state is read and sent with the check.result.
    expect(failing.counts).toEqual([4, 10]);
    const sent = (await q(c, "SELECT payload FROM outbox WHERE kind = 'notify'")).slice(before.length).map((r) => r['payload'] as Record<string, unknown>);
    expect(sent).toEqual([expect.objectContaining({ incidentId: root?.['id'], reason: 'repeat' })]);
    expect(await q(c, 'SELECT 1 FROM incidents WHERE root_check_id = $1', [gateway])).toHaveLength(0);
  });
});
