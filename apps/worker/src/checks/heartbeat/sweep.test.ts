// The sweep against a recording fake of the database: one snapshot statement per evaluation, one failing check does not stop the
// others and is reported as a no_data result. The SQL itself runs in sweep.integration.ts.
import type { AppDatabase, Scope, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../logger.ts';
import { HeartbeatSweep, SNAPSHOT_SQL } from './sweep.ts';

const ORG = '00000000-0000-7000-8000-000000000001';
const GOOD = '00000000-0000-7000-8000-00000000000a';
const BAD = '00000000-0000-7000-8000-00000000000b';
const ENV = '00000000-0000-7000-8000-0000000000e1';
const at = (h: number, m = 0): Date => new Date(Date.UTC(2026, 11, 1, h, m));

interface Call {
  readonly checkId: unknown;
  readonly sql: string;
  readonly values: readonly unknown[];
}

function fakes(options: { readonly failSnapshotOf?: string } = {}) {
  const calls: Call[] = [];
  const inserted: unknown[] = [];
  const errors: string[] = [];
  const scope = (query: Scope<unknown>['query']): Scope<unknown> => ({ query }) as unknown as Scope<unknown>;
  const app = {
    tenant: (_org: string, _options: unknown, fn: (scope: Scope<unknown>) => Promise<unknown>) =>
      fn(
        scope(async (sql, values = []) => {
          await Promise.resolve();
          calls.push({ checkId: values[1] ?? values[0], sql, values });
          if (sql.includes('FROM check_due WHERE') && sql.includes('FOR NO KEY UPDATE')) return [{ found: 1 }];
          if (sql.startsWith('WITH c AS')) {
            if (values[1] === options.failSnapshotOf) throw new Error('connection lost');
            return [
              {
                config: { cron: '0 * * * *', tz: 'UTC', grace_min: 15 },
                since_at: at(11, 30),
                last_ping: at(12, 1),
                last_start: null,
                last_finish: null,
                last_fail: null,
                first_start: null,
                now_at: at(12, 30),
              },
            ];
          }
          if (sql.startsWith('SELECT date_trunc')) return [{ now_at: at(12, 30) }];
          if (sql.includes('FROM checks c JOIN environments e')) return [{ id: ENV }];
          if (sql.includes('FROM check_results_of_org')) return [];
          if (sql.includes('INSERT INTO')) {
            inserted.push(values);
            return [];
          }
          return [];
        }),
      ),
  } as unknown as AppDatabase<unknown>;
  const system = {
    system: (fn: (scope: Scope<unknown>) => Promise<unknown>) =>
      fn(
        scope(async (sql) => {
          await Promise.resolve();
          if (sql.includes('FOR NO KEY UPDATE OF d SKIP LOCKED')) {
            return [
              { org_id: ORG, check_id: BAD, interval_s: 30 },
              { org_id: ORG, check_id: GOOD, interval_s: 30 },
            ];
          }
          return [];
        }),
      ),
  } as unknown as SystemDatabase<unknown>;
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (event) => errors.push(event) };
  return { calls, inserted, errors, sweep: new HeartbeatSweep({ app, system, logger, batchSize: 10 }) };
}

describe('HeartbeatSweep', () => {
  it('reads every event field, the creation time and the clock in ONE statement per evaluation', async () => {
    const { calls, inserted, sweep } = fakes();
    await sweep.evaluate({ orgId: ORG, checkId: GOOD, intervalS: 30 });
    const readers = calls.filter((call) => call.sql.includes('heartbeat_runs') || call.sql.includes('created_at') || call.sql.includes('statement_timestamp'));
    expect(readers).toHaveLength(1);
    for (const column of ['since_at', 'last_ping', 'last_start', 'last_finish', 'last_fail', 'first_start', 'now_at']) expect(readers[0]?.sql).toContain(column);
    // ok for the 12:00 fire, one environment
    expect(inserted).toHaveLength(1);
    const move = calls.find((call) => call.sql.startsWith('UPDATE check_due'));
    expect(move?.values[2]).toEqual(new Date(at(12, 30).getTime() + 30_000));
  });

  it('a check that throws is caught on its own: logged, reported as no_data, the next one is evaluated', async () => {
    const { inserted, errors, sweep } = fakes({ failSnapshotOf: BAD });
    const report = await sweep.tick();
    expect(report).toMatchObject({ claimed: 2, failed: 1, written: 1 });
    expect(errors).toEqual(['heartbeat.evaluation_failed']);
    // the no_data of the failed check and the ok of the good one
    expect(inserted).toHaveLength(2);
    const texts = inserted.map((values) => JSON.stringify(values));
    expect(texts.some((text) => text.includes(BAD) && text.includes('heartbeat_evaluation_failed') && text.includes('no_data'))).toBe(true);
    expect(texts.some((text) => text.includes(GOOD) && text.includes('"ok"'))).toBe(true);
  });

  it('the snapshot is five lookups of one event each, every bound an index condition (T-192; plans: migrations.integration.ts 0004-10)', () => {
    const lookups = SNAPSHOT_SQL.match(/FROM heartbeat_runs r\s+WHERE r\.org_id = \$1 AND r\.check_id = \$2 AND r\.event = '(ping|start|finish|fail)'/g) ?? [];
    expect(lookups).toHaveLength(5);
    expect(SNAPSHOT_SQL.match(/ORDER BY r\.at DESC LIMIT 1\)/g)).toHaveLength(4);
    expect(SNAPSHOT_SQL.match(/ORDER BY r\.at ASC LIMIT 1\) AS first_start/g)).toHaveLength(1);
    // l once (not inlined into first_start), and its bound without coalesce (leaky under row level security: a filter, not a bound)
    expect(SNAPSHOT_SQL).toContain('), l AS MATERIALIZED (');
    expect(SNAPSHOT_SQL).not.toMatch(/coalesce|max\(|min\(/i);
    expect(SNAPSHOT_SQL).toContain("r.at >= greatest(greatest(l.last_ping, l.last_finish, l.last_fail) + interval '1 millisecond', c.since_at)");
  });
});
