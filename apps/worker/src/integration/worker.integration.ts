// The wiring of startWorker (T-191) against the dev stand: the heartbeat sweep runs with the scheduler and stops with it, shutdown
// closes the check runner after the consumers, the prefetch is capped by the runner's threads, and too few threads stop the start.
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.ts';
import { RunCapacityError } from '../jobs/consumer.ts';
import { silentLogger } from '../logger.ts';
import { type CheckRunner, inProcessRunner } from '../runner/runner.ts';
import { startWorker } from '../worker.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  type Company,
  createCompany,
  DATABASE,
  dueOf,
  purgeQueues,
  REDIS_URL,
  redisPrefix,
  removeAllChecks,
  type System,
  systemDatabase,
  waitFor,
} from './support.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
const keyring = parseKeyring(KEY);

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
  await purgeQueues();
});

const env = (over: Record<string, string> = {}) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  ENCRYPTION_KEY: KEY,
  ...over,
});

function spyRunner(): CheckRunner & { readonly closed: () => number } {
  let closed = 0;
  return {
    ...inProcessRunner(() => Promise.reject(new Error('no run in this test'))),
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
    closed: () => closed,
  };
}

/** A heartbeat check that never fires again, due now: an evaluation moves its due row ahead. */
async function dueHeartbeat(c: Company): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5, $6)`,
      [c.orgId, id, c.serviceId, JSON.stringify({ cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 }), createHash('sha256').update(token).digest(), enc],
    );
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, now())', [c.orgId, id]);
  });
  return id;
}

describe('startWorker wiring (T-191)', () => {
  it('the heartbeat sweep starts and stops with the scheduler; shutdown closes the runner once, after the consumers', async () => {
    const runner = spyRunner();
    const worker = await startWorker(loadConfig(env({ WORKER_LOCATIONS: 'fra', WORKER_SCHEDULER: 'on' })), {
      logger: silentLogger,
      runner,
      runnerThreads: 4,
      redisPrefix: redisPrefix(),
      heartbeatTickMs: 50,
    });
    const c = await createCompany(app, 0);
    try {
      expect(worker.scheduler).not.toBeNull();
      expect(worker.heartbeat).not.toBeNull();
      expect(worker.consumer?.prefetch).toBe(4);
      // running: a due heartbeat is evaluated (its due row moves ahead)
      const running = await dueHeartbeat(c);
      await waitFor(async () => ((await dueOf(app, c.orgId)).get(running) ?? 0) > Date.now() + 5_000, 10_000, 'the evaluation of the sweep');
      expect(runner.closed()).toBe(0);
    } finally {
      await worker.close(1_000);
    }
    expect(runner.closed()).toBe(1);
    // stopped: a heartbeat due now stays due
    const stopped = await dueHeartbeat(c);
    const before = (await dueOf(app, c.orgId)).get(stopped);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await dueOf(app, c.orgId)).get(stopped)).toBe(before);
    // a second close is the same stop: the runner is closed once
    await worker.close(1_000);
    expect(runner.closed()).toBe(1);
  });

  it('WORKER_SCHEDULER=off: no scheduler, no round sweep, no heartbeat sweep', async () => {
    const worker = await startWorker(loadConfig(env({ WORKER_SCHEDULER: 'off' })), { logger: silentLogger, runner: null });
    try {
      expect([worker.scheduler, worker.sweeper, worker.heartbeat, worker.consumer]).toEqual([null, null, null, null]);
    } finally {
      await worker.close(1_000);
    }
  });

  it('fewer runner threads than locations: refuses to start before connecting, and closes the runner', async () => {
    const runner = spyRunner();
    await expect(
      startWorker(loadConfig(env({ WORKER_LOCATIONS: 'fra,hel,msk' })), { logger: silentLogger, runner, runnerThreads: 2 }),
    ).rejects.toBeInstanceOf(RunCapacityError);
    expect(runner.closed()).toBe(1);
  });

  it('caps the prefetch per location at runnerThreads / locations', async () => {
    const runner = spyRunner();
    const worker = await startWorker(loadConfig(env({ WORKER_LOCATIONS: 'fra,hel', WORKER_PREFETCH: '16', WORKER_SCHEDULER: 'off' })), {
      logger: silentLogger,
      runner,
      runnerThreads: 5,
      redisPrefix: redisPrefix(),
    });
    try {
      expect(worker.consumer?.prefetch).toBe(2);
      await waitFor(() => Promise.resolve(worker.consumer?.subscribed.length === 2), 10_000, 'both locations subscribed');
    } finally {
      await worker.close(1_000);
    }
    expect(runner.closed()).toBe(1);
  });
});
