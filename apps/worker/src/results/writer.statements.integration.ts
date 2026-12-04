// Round trips of one result (T-222): the writer and the engine run every statement of a result in one transaction, through the scope's
// `query`, and on the dev stand each one costs about 10 ms. A counting scope counts them per write, so a change that adds round trips to
// the hot path fails here, not only in the load test. The statements of the scope itself (BEGIN, context, verify, COMMIT, DISCARD ALL)
// are not the writer's and are not counted. Before T-222: 11 and 16 per result in a round that opens nothing, 11 and 24 in a round
// that opens.
import type { TenantOptions, TenantScope } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, createCompany, removeAllChecks, type System, systemDatabase } from '../integration/support.ts';
import { ResultWriter, type WriteOutcome } from './writer.ts';

const CHECKS = 6;
const LOCATIONS = ['fra', 'hel'] as const;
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

/** The app database whose tenant scopes count their statements; `counts` holds one entry per scope, in the order they ended. */
function counting(inner: App): { readonly db: App; readonly counts: number[] } {
  const counts: number[] = [];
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
          query: (sql, values) => {
            n += 1;
            return scope.query(sql, values);
          },
        }),
      )
      .finally(() => counts.push(n));
  }
  return { db: { ...inner, tenant }, counts };
}

describe('round trips of one result', () => {
  it('a round that opens nothing, a round that opens, a duplicate and a deleted check each take a fixed number of statements', async () => {
    await removeAllChecks(app, system);
    const c = await createCompany(app, CHECKS, [...LOCATIONS]);
    await app.tenant(c.orgId, async ({ query }) => {
      for (const checkId of c.checkIds) {
        await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
      }
    });
    const base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
    let clock = 0;
    const counted = counting(app);
    const writer = new ResultWriter(counted.db, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });
    const jobOf = (checkId: string, location: (typeof LOCATIONS)[number], slotAt: number): RunJob => ({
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
    /** Every result of a round, one after another; the statements of each write and its outcome. */
    const round = async (slotAt: number): Promise<{ counts: number[]; outcomes: WriteOutcome[] }> => {
      clock = slotAt + 1_000;
      counted.counts.length = 0;
      const outcomes: WriteOutcome[] = [];
      for (const checkId of c.checkIds) {
        for (const location of LOCATIONS) outcomes.push(await writer.write(jobOf(checkId, location, slotAt), fail, new Date(slotAt + 100)));
      }
      return { counts: [...counted.counts], outcomes };
    };

    // Round 0, first failure: the first result creates the round with the result (lock, store + round, settle: pending), the second
    // decides it (lock, store, settle, context, cursor + verdict). Nothing opens (flapping guard).
    const warm = await round(base);
    expect(warm.outcomes.every((o) => o === 'written')).toBe(true);
    expect(warm.counts).toEqual(c.checkIds.flatMap(() => [3, 5]));
    expect(await app.tenant(c.orgId, ({ query }) => query('SELECT 1 FROM incidents'))).toHaveLength(0);

    // Round 1 confirms: the second result opens (lock, store, settle, context with the admins of the copy, cursor + verdict + company
    // lock, the opening with its events, alert, outbox and fedBy).
    const outage = await round(base + INTERVAL_MS);
    expect(outage.outcomes.every((o) => o === 'written')).toBe(true);
    expect(outage.counts).toEqual(c.checkIds.flatMap(() => [3, 6]));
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
    expect(await writer.write(jobOf(first, 'fra', base + INTERVAL_MS), fail, new Date(base + INTERVAL_MS + 100))).toBe('duplicate');
    expect(counted.counts).toEqual([2]);

    // A deleted check (no due row): the lock only.
    await app.tenant(c.orgId, ({ query }) => query('DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, first]));
    counted.counts.length = 0;
    expect(await writer.write(jobOf(first, 'fra', base + 2 * INTERVAL_MS), fail, new Date(base + 2 * INTERVAL_MS + 100))).toBe('gone');
    expect(counted.counts).toEqual([1]);
  });
});
