// The scheduler and the pause of cloud runs (T-353): a claimed due row of a paused check is moved past its slot like any other (its grid
// stays, the row is not claimed again and again) but no job of it is published; a running check of the same batch is published.
import type { OutgoingMessage } from '../amqp/broker.ts';
import type { Scope, SystemDatabase } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { decodeJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import { Scheduler } from './scheduler.ts';

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const ORG = '00000000-0000-4000-8000-000000000353';
const SERVICE = '00000000-0000-4000-8000-000000003530';
const RUNNING = '00000000-0000-4000-8000-000000003531';
const PAUSED = '00000000-0000-4000-8000-000000003532';
const ENV = '00000000-0000-4000-8000-000000003533';
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

const due = (checkId: string, reason: string | null): Record<string, unknown> => ({
  org_id: ORG,
  check_id: checkId,
  due_at: new Date(NOW - 1_000),
  service_id: SERVICE,
  kind: 'tcp',
  interval_s: 60,
  timeout_ms: 5_000,
  run_from: ['fra', 'hel', 'agent:00000000-0000-4000-8000-000000003539'],
  env_ids: null,
  cloud_paused_reason: reason,
});

function stand(rows: readonly Record<string, unknown>[]): { scheduler: Scheduler; published: OutgoingMessage[]; moved: unknown[][] } {
  const published: OutgoingMessage[] = [];
  const moved: unknown[][] = [];
  const query = (sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> => {
    if (sql.includes('FROM check_due d JOIN checks c')) return Promise.resolve([...rows]);
    if (sql.includes('FROM service_envs se')) return Promise.resolve([{ org_id: ORG, service_id: SERVICE, env_id: ENV, address_via: 'cloud' }]);
    if (sql.startsWith('UPDATE check_due')) {
      moved.push([...params]);
      return Promise.resolve([]);
    }
    return Promise.reject(new Error(`unexpected statement: ${sql}`));
  };
  const db = { system: (work: (scope: Scope<unknown>) => Promise<unknown>) => work({ query } as unknown as Scope<unknown>) } as unknown as SystemDatabase<unknown>;
  const broker = {
    publish: (messages: readonly OutgoingMessage[]) => {
      published.push(...messages);
      return Promise.resolve();
    },
  };
  return { scheduler: new Scheduler({ db, broker, logger: silent, now: () => NOW }), published, moved };
}

describe('Scheduler.claimBatch and paused checks (T-353)', () => {
  it('a paused check is moved but publishes nothing; the running one publishes a job per cloud location', async () => {
    const { scheduler, published, moved } = stand([due(RUNNING, null), due(PAUSED, 'domain_revoked')]);
    await expect(scheduler.claimBatch()).resolves.toEqual({ claimed: 2, published: 2 });
    const jobs = published.map((message) => decodeJob(message.body));
    expect(jobs.map((job) => [job?.checkId, job?.location])).toEqual([
      [RUNNING, 'fra'],
      [RUNNING, 'hel'],
    ]);
    // both due rows move past their slot
    expect(moved).toHaveLength(1);
    expect(moved[0]?.[1]).toEqual([RUNNING, PAUSED]);
    const next = moved[0]?.[2] as Date[];
    for (const at of next) expect(at.getTime()).toBeGreaterThan(NOW - 1_000);
  });

  it('only paused checks: nothing is published, the rows still move', async () => {
    const { scheduler, published, moved } = stand([due(PAUSED, 'domain_revoked')]);
    await expect(scheduler.claimBatch()).resolves.toEqual({ claimed: 1, published: 0 });
    expect(published).toEqual([]);
    expect(moved[0]?.[1]).toEqual([PAUSED]);
  });

  it('a reason this version does not know is a pause as well (fail closed)', async () => {
    const { scheduler, published } = stand([due(PAUSED, 'something_later')]);
    await expect(scheduler.claimBatch()).resolves.toEqual({ claimed: 1, published: 0 });
    expect(published).toEqual([]);
  });

  it('a row without the column is refused, not run (the statement must name it)', async () => {
    const row = due(RUNNING, null);
    delete row['cloud_paused_reason'];
    const { scheduler, published } = stand([row]);
    await expect(scheduler.claimBatch()).rejects.toThrow();
    expect(published).toEqual([]);
  });
});
