// DZ-30 (T-546): checks that list a cloud location without a probe. The whole path of a cloud check against the dev stand: the scheduler
// publishes to the run queues, a run consumer per location takes its queue, the result writer stores the result and the incident engine
// decides in its transaction, the round sweep decides what waits for a deadline. Only the probes are fakes (a runner per location).
//
// The bug: production runs only fra, new checks were created with fra and hel. An engine that expects every location of run_from waits
// for hel in every round: a failure is decided only by the round sweep at the deadline (a late alert), and a round that fra says ok is
// never ok (blind), so the incident never closes by itself.
import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Broker } from '../amqp/broker.ts';
import { runQueue } from '../amqp/topology.ts';
import { loadConfig } from '../config.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import { INTERIM_ENGINE_PARAMS } from '../incidents/params.ts';
import { RoundSweeper } from '../incidents/sweep.ts';
import { redisClaims } from '../jobs/claims.ts';
import { RunConsumer } from '../jobs/consumer.ts';
import { silentLogger } from '../logger.ts';
import { ResultWriter } from '../results/writer.ts';
import { inProcessRunner, type RunResult } from '../runner/runner.ts';
import { Scheduler } from '../schedule/scheduler.ts';
import { type CloudLocation, gridAtOrBefore } from '../schedule/slots.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  broker,
  type Company,
  createCompany,
  DATABASE,
  PG_PORT,
  purgeQueues,
  REDIS_URL,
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

const INTERVAL_S = 30;
const INTERVAL_MS = INTERVAL_S * 1000;
const TIMEOUT_MS = 2_000;
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

/** What each fake probe answers now. */
const answers: Record<CloudLocation, RunResult> = { fra: ok, hel: ok, msk: ok };
const answer = (outcome: 'ok' | 'fail', ...locations: CloudLocation[]): void => {
  for (const location of locations) answers[location] = outcome === 'ok' ? ok : fail;
};

/** The clock of every part of the installation (scheduler, consumers, writer, sweep). */
let clock = 0;
const now = (): number => clock;
/** The grid of the check: slot(n) is its n-th point, an hour ago and on (a recent round is never stale). */
let base = 0;
const slot = (n: number): number => base + n * INTERVAL_MS;
/** After the deadline of the round at slot(n): the round sweep decides it. */
const afterDeadline = (n: number): number => slot(n) + INTERVAL_MS + TIMEOUT_MS + INTERIM_ENGINE_PARAMS.roundSlackMs + 1;

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

/** The server environment of the worker: only the variables of this file change between installations. */
const environment = (over: Record<string, string>) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:${PG_PORT}/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:${PG_PORT}/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  ENCRYPTION_KEY: KEY,
  WORKER_NOTIFIER: 'off',
  ...over,
});

interface Installation {
  readonly scheduler: Scheduler;
  readonly sweeper: RoundSweeper;
  /** Stops the probe of one location (its consumer): it never answers again. */
  lose(location: CloudLocation): Promise<void>;
  stop(): Promise<void>;
}

/**
 * The parts of a worker wired from its configuration (loadConfig) as worker.ts wires them: one consumer per location this worker runs,
 * one engine for the writer and the sweep. `legacy`: the engine and the scheduler without the list of working locations (before T-546).
 */
async function install(over: Record<string, string>, legacy = false): Promise<Installation> {
  const config = loadConfig(environment(over));
  const working = legacy ? {} : { cloudLocations: config.cloudLocations ?? [] };
  const engine = new IncidentEngine({ logger: silentLogger, ...working });
  const b: Broker = broker(`it-locations-${Math.random().toString(36).slice(2, 8)}`);
  const runner = inProcessRunner((job) => Promise.resolve(answers[job.location]));
  const writer = new ResultWriter(app, { engine, logger: silentLogger, now });
  const prefix = redisPrefix();
  const consumers = new Map(
    config.locations.map((location) => [
      location,
      new RunConsumer({ broker: b, locations: [location], runner, writer, claims: redisClaims(cache, prefix), logger: silentLogger, prefetch: 4, marginMs: 1_000, now }),
    ]),
  );
  await b.start();
  return {
    scheduler: new Scheduler({ db: system, broker: b, logger: silentLogger, now, ...working }),
    sweeper: new RoundSweeper({ system, app, engine, logger: silentLogger, now }),
    lose: async (location) => {
      await consumers.get(location)?.stop(1_000);
      consumers.delete(location);
    },
    stop: async () => {
      for (const consumer of consumers.values()) await consumer.stop(1_000);
      await b.close();
    },
  };
}

/**
 * A company with one http check from fra and hel as the form created it before DZ-30 (min_locations 1 since T-423: one failing location
 * confirms), due at slot(0).
 */
async function fraAndHelCheck(): Promise<{ c: Company; check: string }> {
  const c = await createCompany(app, 1, ['fra', 'hel']);
  const check = c.checkIds[0]!;
  base = gridAtOrBefore(check, INTERVAL_S, Date.now() - 3_600_000);
  await app.tenant(c.orgId, async ({ query }) => {
    await query('UPDATE checks SET timeout_ms = $2, min_locations = 1 WHERE id = $1', [check, TIMEOUT_MS]);
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, check, new Date(slot(0))]);
  });
  return { c, check };
}

/** The round at slot(n): the scheduler publishes it, the consumers run it; waits for `results` new results of the company. */
async function runRound(installation: Installation, c: Company, n: number, results: number): Promise<void> {
  clock = slot(n) + 1_000;
  const before = (await resultsOf(app, c.orgId)).length;
  await installation.scheduler.tick();
  await waitFor(async () => (await resultsOf(app, c.orgId)).length >= before + results, 20_000, `${results} result(s) of round ${n}`);
  // No result beyond the expected ones comes late.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect((await resultsOf(app, c.orgId)).length).toBe(before + results);
}

async function sweepAfter(installation: Installation, n: number): Promise<void> {
  clock = afterDeadline(n);
  await installation.sweeper.tick();
}

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));
const verdicts = async (c: Company, check: string) =>
  (await q(c, 'SELECT verdict FROM check_rounds WHERE check_id = $1 AND env_id = $2 ORDER BY at', [check, c.envId])).map((r) => r['verdict']);
const expectedOf = async (c: Company, check: string) =>
  (await q(c, 'SELECT expected FROM check_rounds WHERE check_id = $1 ORDER BY at', [check])).map((r) =>
    (r['expected'] as { location: string }[]).map((e) => e.location),
  );
const statuses = async (c: Company) => (await q(c, 'SELECT status FROM incidents ORDER BY number')).map((r) => r['status']);
const reasons = async (c: Company) => (await q(c, "SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id")).map((r) => (r['payload'] as Record<string, unknown>)['reason']);
const queued = async (location: CloudLocation): Promise<number> =>
  withAmqp(async (model) => {
    const channel = await model.createChannel();
    const { messageCount } = await channel.checkQueue(runQueue(location));
    await channel.close();
    return messageCount;
  });

describe('DZ-30: a check of fra and hel on an installation whose only probe is fra', () => {
  it('reproduces the bug with the engine of before T-546: the failure waits for the deadline, the recovery is never an ok round', async () => {
    const { c, check } = await fraAndHelCheck();
    const worker = await install({ WORKER_LOCATIONS: 'fra' }, true);
    try {
      answer('fail', 'fra');
      await runRound(worker, c, 0, 1);
      await runRound(worker, c, 1, 1);
      // Two failing rounds of fra: the flapping guard (2 of 3) would open now, but both rounds wait for hel.
      expect(await verdicts(c, check)).toEqual([null, null]);
      expect(await statuses(c)).toEqual([]);
      // Runs for hel are published, and nobody takes them.
      expect(await queued('hel')).toBe(2);
      // The alert comes only with the round sweep, a round deadline late.
      await sweepAfter(worker, 1);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
      expect(await statuses(c)).toEqual(['triggered']);
      // The service is back: fra says ok, the rounds wait for hel, then go blind. The incident never closes by itself.
      answer('ok', 'fra');
      await runRound(worker, c, 3, 1);
      await runRound(worker, c, 4, 1);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', null, null]);
      await sweepAfter(worker, 4);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'blind', 'blind']);
      expect(await statuses(c)).toEqual(['triggered']);
      expect(await reasons(c)).toEqual(['opened']);
    } finally {
      await worker.stop();
    }
  });

  it('failure and recovery on one location: CLOUD_LOCATIONS unset takes WORKER_LOCATIONS=fra, nothing waits for hel', async () => {
    const { c, check } = await fraAndHelCheck();
    const worker = await install({ WORKER_LOCATIONS: 'fra' });
    try {
      answer('fail', 'fra');
      await runRound(worker, c, 0, 1);
      expect(await verdicts(c, check)).toEqual(['fail']);
      expect(await statuses(c)).toEqual([]);
      await runRound(worker, c, 1, 1);
      // Opened by the second failing result itself, not by the sweep.
      expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
      expect(await statuses(c)).toEqual(['triggered']);
      expect(await expectedOf(c, check)).toEqual([['fra'], ['fra']]);
      // No run is published for hel.
      expect(await queued('hel')).toBe(0);
      answer('ok', 'fra');
      await runRound(worker, c, 2, 1);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'ok']);
      expect(await statuses(c)).toEqual(['resolved']);
      expect(await reasons(c)).toEqual(['opened', 'recovery']);
    } finally {
      await worker.stop();
    }
  });

  it('the second location disappears during a failure: the round left waiting for it is decided by fra, the incident closes', async () => {
    const { c, check } = await fraAndHelCheck();
    const both = await install({ WORKER_LOCATIONS: 'fra,hel' });
    let worker: Installation | null = null;
    try {
      answer('fail', 'fra', 'hel');
      await runRound(both, c, 0, 2);
      await runRound(both, c, 1, 2);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
      expect(await statuses(c)).toEqual(['triggered']);
      // hel loses its probe in the middle of the failure: the round of slot 2 waits for it.
      await both.lose('hel');
      await runRound(both, c, 2, 1);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', null]);
      expect(await expectedOf(c, check)).toEqual([
        ['fra', 'hel'],
        ['fra', 'hel'],
        ['fra', 'hel'],
      ]);
      await both.stop();
      // The installation is told: only fra works. Before any deadline, fra's next result decides the waiting round, then its own.
      worker = await install({ WORKER_LOCATIONS: 'fra', CLOUD_LOCATIONS: 'fra' });
      answer('ok', 'fra');
      await runRound(worker, c, 3, 1);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'fail', 'ok']);
      expect(await statuses(c)).toEqual(['resolved']);
      expect(await reasons(c)).toEqual(['opened', 'recovery']);
      // Only the run of slot 2, published before the change, is left for hel; none after it.
      expect(await queued('hel')).toBe(1);
    } finally {
      await both.stop().catch(() => undefined);
      await worker?.stop();
    }
  });

  it('a second location added later: its rounds wait for it again, and it takes part in the failure and the recovery', async () => {
    const { c, check } = await fraAndHelCheck();
    const fraOnly = await install({ WORKER_LOCATIONS: 'fra' });
    let both: Installation | null = null;
    try {
      answer('fail', 'fra', 'hel');
      await runRound(fraOnly, c, 0, 1);
      await runRound(fraOnly, c, 1, 1);
      expect(await statuses(c)).toEqual(['triggered']);
      await fraOnly.stop();
      // hel gets a probe: every worker is given CLOUD_LOCATIONS=fra,hel.
      both = await install({ WORKER_LOCATIONS: 'fra,hel', CLOUD_LOCATIONS: 'hel,fra' });
      await runRound(both, c, 2, 2);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'fail']);
      expect(await expectedOf(c, check)).toEqual([['fra'], ['fra'], ['fra', 'hel']]);
      expect(await statuses(c)).toEqual(['triggered']);
      // fra is back, hel still fails: hel alone confirms (min_locations 1), the incident stays open.
      answer('ok', 'fra');
      await runRound(both, c, 3, 2);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'fail', 'fail']);
      expect(await statuses(c)).toEqual(['triggered']);
      answer('ok', 'hel');
      await runRound(both, c, 4, 2);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'fail', 'fail', 'ok']);
      expect(await statuses(c)).toEqual(['resolved']);
      expect(await reasons(c)).toEqual(['opened', 'recovery']);
    } finally {
      await fraOnly.stop().catch(() => undefined);
      await both?.stop();
    }
  });
});
