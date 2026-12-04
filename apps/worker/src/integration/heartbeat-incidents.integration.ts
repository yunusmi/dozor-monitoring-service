// Heartbeat results into the incident engine (T-191) against the dev stand: the heartbeat sweep writes a result per fire (location
// `heartbeat`, round_at = the fire instant, one row per enabled environment) and gives it to the engine in the same transaction; the
// engine creates the round with the one expected location `heartbeat` and the deadline fire + grace + settle + sweep margin.
// The end-to-end case runs on the real clock (signals and creation are stamped by the database and cannot be moved): a cron of
// every minute with a grace of 1 minute, so it takes up to about two minutes.
import { createHash, randomBytes } from 'node:crypto';
import { HEARTBEAT_SETTLE_MS, HEARTBEAT_SWEEP_MARGIN_MS } from '@dozor/core/incidents';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { insertResults } from '@dozor/database/models/ops';
import type { AppDatabase, Scope, SystemDatabase } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTLE_MS } from '../checks/heartbeat/rules.ts';
import { HeartbeatSweep } from '../checks/heartbeat/sweep.ts';
import { EngineConflict } from '../incidents/conflict.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import { lockCheckDue } from '../incidents/store.ts';
import { createLogger, type LogLevel, silentLogger } from '../logger.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase, waitFor } from './support.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const MINUTE = 60_000;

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
});

const q = (c: Company, sql: string, params: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, params));

/** A heartbeat check with one failing fire opening an incident (flap 1 of 1) and its due row. */
async function addHeartbeat(c: Company, config: unknown): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await q(
    c,
    `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, flap_n, flap_m, min_locations, heartbeat_token_hash,
                         heartbeat_token_enc)
     VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', 1, 1, 1, $5, $6)`,
    [c.orgId, id, c.serviceId, JSON.stringify(config), hash, enc],
  );
  await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, now())', [c.orgId, id]);
  return id;
}

/** A second enabled environment of the company's service. */
async function addEnvironment(c: Company): Promise<string> {
  const envId = uuidv7();
  await q(c, 'INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, true)', [c.orgId, envId, 'Europe', 'europe']);
  await q(c, 'INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true)', [
    c.orgId,
    c.serviceId,
    envId,
    'https://eu.gateway.example.com',
  ]);
  return envId;
}

function capturingLogger(): { logger: ReturnType<typeof createLogger>; events: { level: LogLevel; event: string }[] } {
  const events: { level: LogLevel; event: string }[] = [];
  const logger = createLogger((level, line) => {
    const parsed = JSON.parse(line) as { event?: unknown };
    events.push({ level, event: typeof parsed.event === 'string' ? parsed.event : '' });
  });
  return { logger, events };
}

/** A heartbeat result written and given to the engine the way the sweep does it: one transaction, under the due row lock. */
async function writeHeartbeat(engine: IncidentEngine, c: Company, checkId: string, envId: string, roundAt: number, outcome: 'ok' | 'fail') {
  await app.tenant(c.orgId, async ({ query }) => {
    expect(await lockCheckDue(query, c.orgId, checkId)).toBe(true);
    await insertResults(query, c.orgId, [
      {
        time: new Date(),
        checkId,
        envId,
        location: 'heartbeat',
        roundAt: new Date(roundAt),
        outcome,
        latencyMs: null,
        status: null,
        error: outcome === 'fail' ? 'heartbeat missed' : null,
        payload: null,
      },
    ]);
    await engine.afterResult({ query, orgId: c.orgId }, { checkId, envId, roundAt }, Date.now());
  });
}

const rounds = (c: Company, checkId: string) =>
  q(c, 'SELECT env_id, at, deadline_at, expected, verdict FROM check_rounds WHERE check_id = $1 ORDER BY at, env_id', [checkId]);
const incidents = (c: Company, checkId: string) =>
  q(c, "SELECT env_id, status FROM incidents WHERE kind = 'check' AND root_check_id = $1 ORDER BY env_id", [checkId]);

describe('heartbeat results in the incident engine', () => {
  it('the settle time of the round deadline (core) is the settle time of the heartbeat sweep', () => {
    expect(HEARTBEAT_SETTLE_MS).toBe(SETTLE_MS);
  });

  it('a heartbeat result creates a round with the one location `heartbeat` and the deadline fire + grace + 65 s', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addHeartbeat(c, { cron: '0 * * * *', tz: 'UTC', grace_min: 15 });
    const engine = new IncidentEngine({ logger: silentLogger });
    const fire = Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE;
    await writeHeartbeat(engine, c, checkId, c.envId, fire, 'fail');
    const [round, ...more] = await rounds(c, checkId);
    expect(more).toHaveLength(0);
    expect(round?.['env_id']).toBe(c.envId);
    expect((round?.['at'] as Date).getTime()).toBe(fire);
    expect((round?.['deadline_at'] as Date).getTime()).toBe(fire + 15 * MINUTE + HEARTBEAT_SETTLE_MS + HEARTBEAT_SWEEP_MARGIN_MS);
    expect(round?.['expected']).toEqual([{ location: 'heartbeat', source: 'agent', offline: false }]);
    // the one expected location reported: decided at once, a failure, one incident
    expect(round?.['verdict']).toBe('fail');
    expect(await incidents(c, checkId)).toEqual([{ env_id: c.envId, status: expect.not.stringMatching(/^resolved$/) as unknown }]);
  });

  it('a heartbeat without a valid grace gets no round (nothing opens) and the refusal is logged at error level', async () => {
    const c = await createCompany(app, 0);
    // a config the contract refuses (an unknown key): the sweep writes no_data config_invalid, the engine has no grace for a deadline
    const checkId = await addHeartbeat(c, { cron: '0 * * * *', tz: 'UTC', grace_min: 15, extra: true });
    const { logger, events } = capturingLogger();
    const engine = new IncidentEngine({ logger });
    const fire = Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE;
    await writeHeartbeat(engine, c, checkId, c.envId, fire, 'fail');
    expect(await rounds(c, checkId)).toEqual([]);
    expect(await incidents(c, checkId)).toEqual([]);
    expect(events).toContainEqual({ level: 'error', event: 'incident.heartbeat_round_refused' });
  });

  it(
    'end to end: a no_data inside the grace does not swallow the missed fire; it opens an incident per enabled environment, a ping closes them',
    async () => {
      const c = await createCompany(app, 0);
      const secondEnv = await addEnvironment(c);
      const envs = [c.envId, secondEnv].sort();
      // createCompany also makes a disabled environment of the service (service_envs.enabled = false): it must get nothing
      const [disabled] = await q(c, 'SELECT enabled FROM service_envs WHERE service_id = $1 AND env_id = $2', [c.serviceId, c.disabledEnvId]);
      expect(disabled?.['enabled']).toBe(false);
      const config = { cron: '* * * * *', tz: 'UTC', grace_min: 1 };
      const checkId = await addHeartbeat(c, config);
      const check = { orgId: c.orgId, checkId, intervalS: 30 };
      const [created] = await q(c, "SELECT date_trunc('milliseconds', created_at) AS at FROM checks WHERE id = $1", [checkId]);
      // the first fire after the creation (fires at or before it are not expected)
      const fire = Math.floor((created?.['at'] as Date).getTime() / MINUTE) * MINUTE + MINUTE;
      const engine = new IncidentEngine({ logger: process.env['IT_LOG'] ? createLogger() : silentLogger });
      const sweep = new HeartbeatSweep({ app, system, engine, logger: silentLogger, tickMs: 200, seedEveryMs: 60_000 });
      sweep.start();
      try {
        // Inside the grace of the fire (late, not judged yet) the check writes a no_data on the evaluation grid at the current time: a
        // broken config for one evaluation. Its grid instant is >= the fire (and IS the fire within its first 30 s, the collision case).
        await waitFor(() => Promise.resolve(Date.now() >= fire + 1_000), 70_000, 'the fire');
        await q(c, 'UPDATE checks SET config = $2 WHERE id = $1', [checkId, JSON.stringify({ ...config, extra: true })]);
        await sweep.evaluate(check);
        await q(c, 'UPDATE checks SET config = $2 WHERE id = $1', [checkId, JSON.stringify(config)]);
        const noData = await q(c, "SELECT env_id, round_at FROM check_results_of_org WHERE check_id = $1 AND outcome = 'no_data' ORDER BY env_id", [checkId]);
        expect(noData.map((row) => row['env_id'])).toEqual(envs);
        const grid = (noData[0]?.['round_at'] as Date).getTime();
        expect(grid).toBeGreaterThanOrEqual(fire);
        // a no_data is a result only: no round, the engine's cursor stays before the fire
        expect(await rounds(c, checkId)).toEqual([]);

        // the fire is missed (no signal by fire + 1 min): the sweep writes its fail 5 s later and the engine opens the incidents
        await waitFor(async () => (await incidents(c, checkId)).length === 2, 90_000, 'the incidents of the missed fire');
        const results = await q(
          c,
          "SELECT env_id, location, round_at FROM check_results_of_org WHERE check_id = $1 AND outcome = 'fail' ORDER BY env_id",
          [checkId],
        );
        // one row per enabled environment (none for the disabled one), at the fire instant, also when the no_data sits there
        expect(results.map((row) => [row['env_id'], row['location'], (row['round_at'] as Date).getTime()])).toEqual(
          envs.map((envId) => [envId, 'heartbeat', fire]),
        );
        // one round per enabled environment, decided as a failure, with the heartbeat deadline
        const failed = await rounds(c, checkId);
        expect(failed.map((row) => [row['env_id'], (row['at'] as Date).getTime(), row['verdict']])).toEqual(envs.map((envId) => [envId, fire, 'fail']));
        for (const row of failed) {
          expect((row['deadline_at'] as Date).getTime()).toBe(fire + MINUTE + HEARTBEAT_SETTLE_MS + HEARTBEAT_SWEEP_MARGIN_MS);
          expect(row['expected']).toEqual([{ location: 'heartbeat', source: 'agent', offline: false }]);
        }
        expect((await incidents(c, checkId)).map((row) => [row['env_id'], row['status'] === 'resolved'])).toEqual(envs.map((envId) => [envId, false]));

        // A ping within the grace of the next fire satisfies it: an evaluation right away writes `ok` for that fire and its round
        // closes the incidents (the first round that does not confirm the failure).
        await q(c, 'INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), checkId, 'ping']);
        await sweep.evaluate(check);
        expect((await incidents(c, checkId)).every((row) => row['status'] === 'resolved')).toBe(true);
        const healthy = (await rounds(c, checkId)).filter((row) => row['verdict'] === 'ok');
        expect(healthy.map((row) => [row['env_id'], (row['at'] as Date).getTime()])).toEqual(envs.map((envId) => [envId, fire + MINUTE]));
        // nothing at all for the disabled environment
        expect(await q(c, 'SELECT 1 FROM check_results_of_org WHERE check_id = $1 AND env_id = $2', [checkId, c.disabledEnvId])).toEqual([]);
        expect(await q(c, 'SELECT 1 FROM check_rounds WHERE check_id = $1 AND env_id = $2', [checkId, c.disabledEnvId])).toEqual([]);
      } finally {
        await sweep.stop();
      }
    },
    200_000,
  );
});

/** An engine that throws a conflict on its first call, then works: the whole evaluation runs again. */
class ConflictOnceEngine extends IncidentEngine {
  calls = 0;
  override async afterResult(...args: Parameters<IncidentEngine['afterResult']>): ReturnType<IncidentEngine['afterResult']> {
    this.calls += 1;
    if (this.calls === 1) throw new EngineConflict('test');
    return super.afterResult(...args);
  }
}

/** An engine with a defect: every call throws. */
class BrokenEngine extends IncidentEngine {
  calls = 0;
  override afterResult(): ReturnType<IncidentEngine['afterResult']> {
    this.calls += 1;
    return Promise.reject(new Error('engine defect'));
  }
}

/** A /fail right after the creation of an hourly check: no fire to blame, a judged fail on the grid of the interval, at once. */
async function failingHeartbeat(c: Company): Promise<string> {
  const checkId = await addHeartbeat(c, { cron: '0 * * * *', tz: 'UTC', grace_min: 15 });
  await q(c, 'INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), checkId, 'fail']);
  return checkId;
}

const resultRows = (c: Company, checkId: string) =>
  q(c, 'SELECT env_id, outcome, error FROM check_results_of_org WHERE check_id = $1 ORDER BY outcome, env_id', [checkId]);

describe('heartbeat sweep and the engine transaction', () => {
  it('a conflict of the engine runs the whole evaluation again: one result per environment, one round, one incident', async () => {
    const c = await createCompany(app, 0);
    const checkId = await failingHeartbeat(c);
    const engine = new ConflictOnceEngine({ logger: silentLogger });
    const { logger, events } = capturingLogger();
    const sweep = new HeartbeatSweep({ app, system, engine, logger });
    expect(await sweep.evaluate({ orgId: c.orgId, checkId, intervalS: 30 })).toBe(1);
    expect(engine.calls).toBe(2);
    expect(events).toContainEqual({ level: 'info', event: 'incident.conflict_retry' });
    expect(events.filter((e) => e.level === 'error')).toEqual([]);
    expect(await resultRows(c, checkId)).toEqual([{ env_id: c.envId, outcome: 'fail', error: 'heartbeat failed: the job reported /fail' }]);
    expect((await rounds(c, checkId)).map((row) => row['verdict'])).toEqual(['fail']);
    expect(await incidents(c, checkId)).toHaveLength(1);
  });

  it('an engine error rolls the results back; the failure report is a no_data result that never goes to the engine', async () => {
    const c = await createCompany(app, 0);
    const checkId = await failingHeartbeat(c);
    const engine = new BrokenEngine({ logger: silentLogger });
    const { logger, events } = capturingLogger();
    const sweep = new HeartbeatSweep({ app, system, engine, logger });
    expect(await sweep.evaluate({ orgId: c.orgId, checkId, intervalS: 30 })).toBe('failed');
    // once: for the judged fail (the no_data of the report is not given to it, so it cannot fail too)
    expect(engine.calls).toBe(1);
    expect(events).toContainEqual({ level: 'error', event: 'incident.engine_gave_up' });
    expect(events).not.toContainEqual({ level: 'error', event: 'heartbeat.failure_unreported' });
    expect(await resultRows(c, checkId)).toEqual([{ env_id: c.envId, outcome: 'no_data', error: 'heartbeat_evaluation_failed' }]);
    expect(await rounds(c, checkId)).toEqual([]);
  });
});

describe('HeartbeatSweep stop (recording fake database)', () => {
  it('leaves the batch loop when stopped: a stop waits for one group of checks, not maxBatchesPerTick x batchSize', async () => {
    const ORG = '00000000-0000-7000-8000-000000000001';
    let claims = 0;
    let evaluations = 0;
    const stopping: { promise: Promise<void> | null } = { promise: null };
    const scope = (query: Scope<unknown>['query']): Scope<unknown> => ({ query }) as unknown as Scope<unknown>;
    const system = {
      system: (fn: (s: Scope<unknown>) => Promise<unknown>) =>
        fn(
          scope(async (sql) => {
            await Promise.resolve();
            if (!sql.includes('FOR NO KEY UPDATE OF d SKIP LOCKED')) return [];
            claims += 1;
            return Array.from({ length: 5 }, (_, i) => ({ org_id: ORG, check_id: `00000000-0000-7000-8000-00000000000${i}`, interval_s: 30 }));
          }),
        ),
    } as unknown as SystemDatabase<unknown>;
    const fakeApp = {
      tenant: async (_org: string, _options: unknown, fn: (s: Scope<unknown>) => Promise<unknown>) => {
        evaluations += 1;
        // the stop comes while the first check is evaluated
        stopping.promise ??= sweep.stop();
        await new Promise((resolve) => setTimeout(resolve, 10));
        // the check is gone: nothing to evaluate
        return fn(scope(() => Promise.resolve([])));
      },
    } as unknown as AppDatabase<unknown>;
    const sweep = new HeartbeatSweep({ app: fakeApp, system, logger: silentLogger, batchSize: 5, concurrency: 1, maxBatchesPerTick: 20, seedEveryMs: 1e9 });
    sweep.start();
    await vi.waitFor(() => expect(stopping.promise).not.toBeNull());
    await stopping.promise;
    expect(claims).toBe(1);
    expect(evaluations).toBe(1);
  });
});
