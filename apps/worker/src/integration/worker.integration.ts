// The wiring of startWorker (T-191) against the dev stand: the heartbeat sweep runs with the scheduler and stops with it, shutdown
// closes the check runner after the consumers, the prefetch is capped by the runner's threads, and too few threads stop the start.
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runQueue } from '../amqp/topology.ts';
import { loadConfig } from '../config.ts';
import { RunCapacityError } from '../jobs/consumer.ts';
import { INTERIM_AGENT_OFFLINE_PARAMS } from '../agents/params.ts';
import { AgentOfflineSweep } from '../agents/sweep.ts';
import { agentLocation } from '../agents/offline.ts';
import { EscalationTimer } from '../escalation/timer.ts';
import { describeError, type Logger, silentLogger } from '../logger.ts';
import { type CheckRunner, inProcessRunner } from '../runner/runner.ts';
import { startWorker } from '../worker.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  type Company,
  createCompany,
  DATABASE,
  PG_PORT,
  dueOf,
  purgeQueues,
  REDIS_URL,
  redisPrefix,
  removeAllChecks,
  type System,
  systemDatabase,
  waitFor,
  withAmqp,
} from './support.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
const keyring = parseKeyring(KEY);

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
/**
 * Every open incident of the slot is closed: the escalation timer of a started worker sweeps every company, so an incident another file
 * left due (one with a copy the timer refuses: escalation.invalid) must not reach it, and the ones of this file reach no later file (T-278).
 */
async function resolveOpenIncidents(): Promise<void> {
  const open = await system.system(async ({ query }) => query("SELECT DISTINCT org_id FROM incidents WHERE status <> 'resolved'"));
  for (const row of open) {
    const orgId = String(row['org_id']);
    await app.tenant(orgId, async ({ query }) => {
      await query("UPDATE incidents SET status = 'resolved', resolved_at = now(), escalate_at = NULL WHERE org_id = $1 AND status <> 'resolved'", [orgId]);
    });
  }
}

afterAll(async () => {
  await resolveOpenIncidents();
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
  await purgeQueues();
});

const env = (over: Record<string, string> = {}) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:${PG_PORT}/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:${PG_PORT}/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  ENCRYPTION_KEY: KEY,
  // required, no default (T-221); the notifier's own wiring is notifier-wiring.integration.ts
  WORKER_NOTIFIER: 'off',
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

/** An open incident told two hours ago whose next escalation step came due an hour ago, with a copy of a two-level policy. */
async function dueIncident(c: Company, checkIndex: number): Promise<string> {
  const id = uuidv7();
  const checkId = c.checkIds[checkIndex];
  const policy = {
    policyId: 'p-it',
    version: 1,
    repeatTimes: 0,
    repeatPauseMin: 15,
    levels: [
      { delayMin: 5, targets: [{ type: 'user', userId: uuidv7() }] },
      { delayMin: 0, targets: [{ type: 'user', userId: uuidv7() }] },
    ],
  };
  const told = new Date(Date.now() - 2 * 3_600_000);
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, last_step_at, last_notified_at, escalation_level, maintenance, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
         'gateway', $6, $7, $6, $6, 0, false, $8, $6)`,
      [c.orgId, id, c.envId, checkId, c.serviceId, told, new Date(Date.now() - 3_600_000), JSON.stringify(policy)],
    );
  });
  return id;
}

const stateOf = async (c: Company, id: string) =>
  (await app.tenant(c.orgId, async ({ query }) => query('SELECT escalation_level, escalate_at FROM incidents WHERE id = $1', [id])))[0];
const notifies = async (c: Company, id: string) =>
  (await app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE kind = 'notify'")))
    .map((r) => r['payload'] as Record<string, unknown>)
    .filter((p) => p['incidentId'] === id);

describe('escalation timer wiring (T-210)', () => {
  it('a started worker escalates a due incident; close() stops the timer', async () => {
    await resolveOpenIncidents();
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (event, error) => void errors.push(`${event}:${String(describeError(error)['code'])}`) };
    const ticks = vi.spyOn(EscalationTimer.prototype, 'tick');
    const worker = await startWorker(loadConfig(env({ WORKER_SCHEDULER: 'on' })), { logger, runner: null, escalationTickMs: 50 });
    const c = await createCompany(app, 2);
    try {
      expect(worker.escalation).not.toBeNull();
      const id = await dueIncident(c, 0);
      await waitFor(async () => (await stateOf(c, id))?.['escalation_level'] === 1, 10_000, 'the escalation of the due incident');
      expect(await notifies(c, id)).toHaveLength(1);
    } finally {
      await worker.close(1_000);
    }
    // stopped: no pass starts any more (several tick periods pass), and an incident due now is left alone
    const after = ticks.mock.calls.length;
    expect(after).toBeGreaterThan(0);
    const left = await dueIncident(c, 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(ticks.mock.calls.length).toBe(after);
    ticks.mockRestore();
    // no failed pass, no give-up, no closed-pool error on the way
    expect(errors.filter((event) => event.startsWith('escalation.'))).toEqual([]);
    expect((await stateOf(c, left))?.['escalation_level']).toBe(0);
    expect(await notifies(c, left)).toHaveLength(0);
  });
});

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

  it('WORKER_SCHEDULER=off: no scheduler, no round sweep, no heartbeat sweep, no escalation timer', async () => {
    const worker = await startWorker(loadConfig(env({ WORKER_SCHEDULER: 'off' })), { logger: silentLogger, runner: null });
    try {
      expect([worker.scheduler, worker.sweeper, worker.heartbeat, worker.agentSweep, worker.escalation, worker.consumer, worker.notifier]).toEqual([null, null, null, null, null, null, null]);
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

describe('working cloud locations wiring (T-546, DZ-30)', () => {
  it('WORKER_LOCATIONS=fra, CLOUD_LOCATIONS unset: a fra+hel check runs only from fra, its round expects only fra, and the derived list is said', async () => {
    const warnings: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
    const logger: Logger = { ...silentLogger, warn: (event, fields = {}) => void warnings.push({ event, fields }) };
    const ok = { outcome: 'ok' as const, latencyMs: 5, status: 200, error: null, payload: null };
    const c = await createCompany(app, 1, ['fra', 'hel']);
    const check = c.checkIds[0]!;
    await app.tenant(c.orgId, async ({ query }) => {
      await query("INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, date_trunc('milliseconds', now()))", [c.orgId, check]);
    });
    const worker = await startWorker(loadConfig(env({ WORKER_LOCATIONS: 'fra', WORKER_SCHEDULER: 'on', CLOUD_LOCATIONS: '' })), {
      logger,
      runner: inProcessRunner(() => Promise.resolve(ok)),
      runnerThreads: 4,
      redisPrefix: redisPrefix(),
      tickMs: 100,
    });
    let expected: unknown[] = [];
    try {
      await waitFor(
        async () => {
          const rows = await app.tenant(c.orgId, async ({ query }) => query('SELECT expected, verdict FROM check_rounds WHERE check_id = $1', [check]));
          expected = rows.map((row) => (row['expected'] as { location: string }[]).map((e) => e.location));
          return rows.length > 0 && rows[0]?.['verdict'] !== null;
        },
        20_000,
        'the decided round of the check',
      );
    } finally {
      await worker.close(1_000);
    }
    // The engine of the worker was given ['fra']: the round is decided by fra alone, at once.
    expect(expected).toEqual([['fra']]);
    // The scheduler of the worker was given ['fra']: no run for hel.
    const helRuns = await withAmqp(async (model) => {
      const channel = await model.createChannel();
      const { messageCount } = await channel.checkQueue(runQueue('hel'));
      await channel.close();
      return messageCount;
    });
    expect(helRuns).toBe(0);
    const derived = warnings.filter((w) => w.event === 'worker.cloud_locations_derived');
    expect(derived).toHaveLength(1);
    expect(derived[0]?.fields).toMatchObject({ cloudLocations: ['fra'], from: 'worker_locations' });
  });
});

/** An agent left online, silent for `silentS` seconds on the database clock, with one http check on it. */
async function silentAgent(c: Company, silentS: number): Promise<string> {
  const agentId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO agents (org_id, id, name, token_hash, env_ids, last_seen_at, status)
       VALUES ($1, $2, 'office', $3, $4::uuid[], now() - make_interval(secs => $5::float8), 'online')`,
      [c.orgId, agentId, randomBytes(32), [c.envId], silentS],
    );
    await query(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, 'http', $4, 30, 2000, $5)`,
      [c.orgId, uuidv7(), c.serviceId, JSON.stringify({ method: 'GET', path: '/health' }), [agentLocation(agentId)]],
    );
  });
  return agentId;
}

const agentRows = async (c: Company, agentId: string) =>
  app.tenant(c.orgId, async ({ query }) => ({
    status: (await query('SELECT status FROM agents WHERE org_id = $1 AND id = $2', [c.orgId, agentId]))[0]?.['status'],
    incidents: Number((await query("SELECT count(*)::int AS n FROM incidents WHERE org_id = $1 AND kind = 'agent_offline'", [c.orgId]))[0]?.['n']),
    noData: Number((await query("SELECT count(*)::int AS n FROM check_results_of_org WHERE org_id = $1 AND outcome = 'no_data'", [c.orgId]))[0]?.['n']),
  }));

describe('agent offline sweep wiring (T-241)', () => {
  it('a started worker judges a silent agent offline; close() stops the sweep', async () => {
    // agents of other tests or runs must not be judged by this worker's ticks
    await system.system(async ({ query }) => query("UPDATE agents SET status = 'offline' WHERE status = 'online'"));
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (event, error) => void errors.push(`${event}:${String(describeError(error)['code'])}`) };
    const ticks = vi.spyOn(AgentOfflineSweep.prototype, 'tick');
    // the shortest params the sweep takes (lostAfterMs > 0, no grace); core still judges by the contract's 60 s, so the agent is silent for 90 s
    const worker = await startWorker(loadConfig(env({ WORKER_SCHEDULER: 'on' })), {
      logger,
      runner: null,
      agentSweepTickMs: 50,
      agentOfflineParams: { ...INTERIM_AGENT_OFFLINE_PARAMS, lostAfterMs: 1_000, graceMs: 0 },
    });
    const c = await createCompany(app, 0);
    try {
      expect(worker.agentSweep).not.toBeNull();
      const agentId = await silentAgent(c, 90);
      await waitFor(async () => (await agentRows(c, agentId)).status === 'offline', 10_000, 'the offline judgement of the silent agent');
      expect(await agentRows(c, agentId)).toEqual({ status: 'offline', incidents: 1, noData: 1 });
    } finally {
      await worker.close(1_000);
    }
    // stopped: no tick starts any more, and an agent silent now stays online
    const after = ticks.mock.calls.length;
    expect(after).toBeGreaterThan(0);
    const left = await silentAgent(c, 90);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(ticks.mock.calls.length).toBe(after);
    ticks.mockRestore();
    expect(errors.filter((event) => event.startsWith('agent.') || event.startsWith('worker.'))).toEqual([]);
    expect((await agentRows(c, left)).status).toBe('online');
    await system.system(async ({ query }) => query("UPDATE agents SET status = 'offline' WHERE status = 'online'"));
  });
});
