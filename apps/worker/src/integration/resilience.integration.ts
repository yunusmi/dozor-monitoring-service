// Concurrent writers, a dropped connection under a live consumer, and the delay tiers.
import type { ChannelModel } from 'amqplib';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DELAY_HEADER, RETRY_EXCHANGE, runQueue } from '../amqp/topology.ts';
import { redisClaims } from '../jobs/claims.ts';
import { RunConsumer } from '../jobs/consumer.ts';
import { encodeJob, type RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { ResultWriter, type WriteOutcome } from '../results/writer.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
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

const ok: RunResult = { outcome: 'ok', latencyMs: 7, status: 200, error: null, payload: null };

function jobFor(company: Company, slotAt: number, location: 'fra' | 'hel' = 'fra'): RunJob {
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
    expiresAt: slotAt + 120_000,
    timeoutMs: 2_000,
  };
}

async function scheduled(company: Company): Promise<void> {
  await app.tenant(company.orgId, async ({ query }) => {
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [
      company.orgId,
      company.checkIds[0],
      new Date(Date.now() + 60_000),
    ]);
  });
}

describe('result writer under concurrency', () => {
  it('N writers of the same run on separate connections write exactly one row', async () => {
    const company = await createCompany(app, 1);
    await scheduled(company);
    const writers = Array.from({ length: 8 }, () => appDatabase());
    try {
      // Several rounds, each a new slot, so a race without the lock has many chances to show.
      for (let round = 0; round < 5; round += 1) {
        const job = jobFor(company, Date.now() - 1_000 - round * 30_000);
        const outcomes: WriteOutcome[] = await Promise.all(writers.map((db) => new ResultWriter(db).write(job, ok, new Date())));
        expect(outcomes.filter((o) => o === 'written')).toHaveLength(1);
        expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(writers.length - 1);
      }
      expect(await resultsOf(app, company.orgId)).toHaveLength(5);
    } finally {
      await Promise.all(writers.map((db) => db.close()));
    }
  });
});

describe('a live consumer', () => {
  it('keeps consuming on the same Broker after its connection drops', async () => {
    const company = await createCompany(app, 1);
    await scheduled(company);
    const b = broker('it-drop');
    const models: ChannelModel[] = [];
    b.onConnect((model) => {
      models.push(model);
      return Promise.resolve();
    });
    const consumer = new RunConsumer({
      broker: b,
      locations: ['fra'],
      runner: inProcessRunner(() => Promise.resolve(ok)),
      writer: new ResultWriter(app),
      claims: redisClaims(cache, redisPrefix()),
      logger: silentLogger,
      marginMs: 1_000,
    });
    const publish = (job: RunJob) =>
      withAmqp(async (model) => {
        const channel = await model.createConfirmChannel();
        channel.publish('dozor.run', job.location, encodeJob(job), { persistent: true, messageId: job.key });
        await channel.waitForConfirms();
        await channel.close();
      });
    try {
      await b.start();
      await publish(jobFor(company, Date.now() - 1_000));
      await waitFor(async () => (await resultsOf(app, company.orgId)).length === 1, 20_000, 'the first result');
      // The connection goes away under the consumer (as on a broker restart or a network cut).
      await models[0]!.close();
      await waitFor(() => Promise.resolve(models.length === 2 && consumer.subscribed.length === 1), 20_000, 'the reconnect');
      await publish(jobFor(company, Date.now() - 31_000));
      await waitFor(async () => (await resultsOf(app, company.orgId)).length === 2, 20_000, 'the result after the reconnect');
    } finally {
      await consumer.stop(2_000);
      await b.close();
    }
  });
});

describe('delay tiers', () => {
  it('a short deferral is not held up behind a long one', async () => {
    const b = broker('it-tiers');
    try {
      await b.start();
      const defer = (marker: string, tier: string) => ({
        exchange: RETRY_EXCHANGE,
        routingKey: 'fra',
        body: Buffer.from(marker),
        options: { persistent: true, headers: { [DELAY_HEADER]: tier } },
      });
      await b.publish([defer('slow', '60s')]);
      const sent = Date.now();
      await b.publish([defer('fast', '1s')]);
      let arrived: string | null = null;
      await waitFor(
        () =>
          withAmqp(async (model) => {
            const channel = await model.createChannel();
            const message = await channel.get(runQueue('fra'), { noAck: true });
            await channel.close();
            if (message !== false) arrived = message.content.toString();
            return arrived !== null;
          }),
        10_000,
        'the short deferral',
      );
      expect(arrived).toBe('fast');
      expect(Date.now() - sent).toBeLessThan(5_000);
      expect(Date.now() - sent).toBeGreaterThanOrEqual(900);
    } finally {
      await b.close();
    }
  });
});
