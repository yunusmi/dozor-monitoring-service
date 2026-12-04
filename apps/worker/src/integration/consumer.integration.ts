import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Broker } from '../amqp/broker.ts';
import { RUN_EXCHANGE } from '../amqp/topology.ts';
import { redisClaims } from '../jobs/claims.ts';
import { RunConsumer } from '../jobs/consumer.ts';
import { encodeJob, type RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { ResultWriter } from '../results/writer.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
import { Scheduler } from '../schedule/scheduler.ts';
import { runKey } from '../schedule/slots.ts';
import {
  type App,
  appDatabase,
  broker,
  type Company,
  createCompany,
  purgeQueues,
  redis,
  redisPrefix,
  removeAllChecks,
  resultsOf,
  type System,
  systemDatabase,
  waitFor,
  withAmqp,
} from './support.ts';

let app: App;
let system: System;
let cache: Redis;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
  cache = redis();
});
afterAll(async () => {
  await app.close();
  await system.close();
  cache.disconnect();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
  await purgeQueues();
});

const ok: RunResult = { outcome: 'ok', latencyMs: 42, status: 200, error: null, payload: null };

/** A runner that counts its runs per key and can be slow. */
function countingRunner(delayMs = 0) {
  const runs = new Map<string, number>();
  const runner = inProcessRunner(async (job) => {
    runs.set(job.key, (runs.get(job.key) ?? 0) + 1);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return job.location === 'hel' ? { ...ok, outcome: 'fail', error: 'HTTP 503', status: 503 } : ok;
  });
  return { runner, runs, total: () => [...runs.values()].reduce((a, b) => a + b, 0) };
}

function startConsumer(
  b: Broker,
  runner: ReturnType<typeof countingRunner>['runner'],
  prefix: string,
  writer = new ResultWriter(app),
) {
  return new RunConsumer({
    broker: b,
    locations: ['fra', 'hel'],
    runner,
    writer,
    claims: redisClaims(cache, prefix),
    logger: silentLogger,
    prefetch: 4,
    marginMs: 1_000,
  });
}

function jobFor(company: Company, location: 'fra' | 'hel' = 'fra'): RunJob {
  const slotAt = Date.now() - 1_000;
  const checkId = company.checkIds[0]!;
  return {
    v: 1,
    key: runKey(company.orgId, checkId, company.envId, location, slotAt),
    orgId: company.orgId,
    checkId,
    envId: company.envId,
    location,
    kind: 'http',
    slotAt,
    expiresAt: slotAt + 60_000,
    timeoutMs: 2_000,
  };
}

/** The due row the scheduler would have made: the writer drops results of a check without one (deleted). */
async function scheduled(company: Company): Promise<void> {
  await app.tenant(company.orgId, async ({ query }) => {
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [
      company.orgId,
      company.checkIds[0],
      new Date(Date.now() + 60_000),
    ]);
  });
}

async function publishRaw(job: RunJob, copies: number): Promise<void> {
  await withAmqp(async (model) => {
    const channel = await model.createConfirmChannel();
    for (let i = 0; i < copies; i += 1) {
      channel.publish(RUN_EXCHANGE, job.location, encodeJob(job), { persistent: true, messageId: job.key });
    }
    await channel.waitForConfirms();
    await channel.close();
  });
}

describe('run consumer and result writer', () => {
  it('writes the results of scheduled runs with their location and round, once each', async () => {
    const company = await createCompany(app, 4);
    const b = broker();
    const db = systemDatabase();
    const counting = countingRunner();
    const consumer = startConsumer(b, counting.runner, redisPrefix());
    try {
      await b.start();
      // Real time: the checks are seeded, then their first slot is moved to now so they are due at once.
      const scheduler = new Scheduler({ db, broker: b, logger: silentLogger });
      await scheduler.tick();
      await app.tenant(company.orgId, async ({ query }) => {
        await query("UPDATE check_due SET due_at = date_trunc('milliseconds', now())");
      });
      expect((await scheduler.tick()).published).toBe(8);
      await waitFor(async () => (await resultsOf(app, company.orgId)).length >= 8, 20_000, 'eight results');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const rows = await resultsOf(app, company.orgId);
      expect(rows).toHaveLength(8);
      expect(new Set(rows.map((row) => `${row.checkId}/${row.location}`)).size).toBe(8);
      expect(rows.filter((row) => row.location === 'fra').every((row) => row.outcome === 'ok')).toBe(true);
      expect(rows.filter((row) => row.location === 'hel').every((row) => row.outcome === 'fail')).toBe(true);
      expect(rows.every((row) => row.envId === company.envId)).toBe(true);
      expect(counting.total()).toBe(8);
    } finally {
      await consumer.stop(5_000);
      await b.close();
      await db.close();
    }
  });

  it('a job delivered twice runs once and is written once', async () => {
    const company = await createCompany(app, 1);
    const job = jobFor(company);
    await scheduled(company);
    const counting = countingRunner(500);
    const prefix = redisPrefix();
    const brokers = [broker('it-a'), broker('it-b')];
    const consumers = brokers.map((b) => startConsumer(b, counting.runner, prefix));
    try {
      await Promise.all(brokers.map((b) => b.start()));
      await publishRaw(job, 3);
      await waitFor(async () => (await resultsOf(app, company.orgId)).length > 0, 20_000, 'the result');
      // The copies that found the claim come back from the delay queue after the claim and find the result.
      await waitFor(() => Promise.resolve(consumers.every((c) => c.inFlight === 0)), 20_000, 'idle consumers');
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      await waitFor(() => Promise.resolve(consumers.every((c) => c.inFlight === 0)), 20_000, 'idle consumers');
      expect(await resultsOf(app, company.orgId)).toHaveLength(1);
      expect(counting.runs.get(job.key)).toBe(1);
    } finally {
      await Promise.all(consumers.map((c) => c.stop(5_000)));
      await Promise.all(brokers.map((b) => b.close()));
    }
  });

  it('a job redelivered after its consumer died between the write and the ack is not written again', async () => {
    const company = await createCompany(app, 1);
    const job = jobFor(company, 'hel');
    await scheduled(company);
    const counting = countingRunner();
    const prefix = redisPrefix();
    const dying = broker('it-dying');
    // The first consumer writes the result and then loses its connection before it can acknowledge.
    const base = new ResultWriter(app);
    let written = false;
    const writer = {
      exists: (j: RunJob) => base.exists(j),
      write: async (j: RunJob, result: RunResult, at: Date) => {
        const outcome = await base.write(j, result, at);
        written = true;
        await dying.close();
        return outcome;
      },
    };
    const first = startConsumer(dying, counting.runner, prefix, writer as unknown as ResultWriter);
    const survivor = broker('it-survivor');
    let second: RunConsumer | null = null;
    try {
      await dying.start();
      await publishRaw(job, 1);
      await waitFor(() => Promise.resolve(written), 20_000, 'the first write');
      await first.stop(2_000);
      expect(await resultsOf(app, company.orgId)).toHaveLength(1);
      // The message was never acknowledged: the broker delivers it again to the next consumer.
      second = startConsumer(survivor, counting.runner, prefix);
      await survivor.start();
      await waitFor(
        async () =>
          withAmqp(async (model) => {
            const channel = await model.createChannel();
            const queue = await channel.checkQueue('dozor.run.hel');
            await channel.close();
            return queue.messageCount === 0 && second?.inFlight === 0;
          }),
        20_000,
        'the redelivery to be handled',
      );
      expect(await resultsOf(app, company.orgId)).toHaveLength(1);
      expect(counting.runs.get(job.key)).toBe(1);
    } finally {
      await second?.stop(2_000);
      await survivor.close();
      await dying.close();
    }
  });

  it('dead-letters a message that is not a job', async () => {
    const b = broker();
    const consumer = startConsumer(b, countingRunner().runner, redisPrefix());
    try {
      await b.start();
      await withAmqp(async (model) => {
        const channel = await model.createConfirmChannel();
        channel.publish(RUN_EXCHANGE, 'fra', Buffer.from('{"not":"a job"}'), { persistent: true });
        await channel.waitForConfirms();
        await channel.close();
      });
      await waitFor(
        async () =>
          withAmqp(async (model) => {
            const channel = await model.createChannel();
            const queue = await channel.checkQueue('dozor.run.dead');
            await channel.close();
            return queue.messageCount === 1;
          }),
        20_000,
        'the dead letter',
      );
    } finally {
      await consumer.stop(2_000);
      await b.close();
    }
  });

  it('a result of a check deleted meanwhile is dropped', async () => {
    const company = await createCompany(app, 1);
    const job = jobFor(company);
    await app.tenant(company.orgId, async ({ query }) => {
      await query('DELETE FROM checks WHERE id = $1', [job.checkId]);
    });
    expect(await new ResultWriter(app).write(job, ok, new Date())).toBe('gone');
    expect(await resultsOf(app, company.orgId)).toHaveLength(0);
  });
});
