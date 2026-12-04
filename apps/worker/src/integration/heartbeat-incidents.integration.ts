// Heartbeat results into the incident engine (T-191) against the dev stand: the heartbeat sweep writes a result per fire (location
// `heartbeat`, round_at = the fire instant, one row per enabled environment) and gives it to the engine in the same transaction; the
// engine creates the round with the one expected location `heartbeat` and the deadline fire + grace + settle + sweep margin.
// The end-to-end case runs on the real clock (signals and creation are stamped by the database and cannot be moved): a cron of
// every minute with a grace of 1 minute, so it takes up to about two and a half minutes.
import { createHash, randomBytes } from 'node:crypto';
import { HEARTBEAT_SETTLE_MS, HEARTBEAT_SWEEP_MARGIN_MS } from '@dozor/core/incidents';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { insertResults } from '@dozor/database/models/ops';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SETTLE_MS } from '../checks/heartbeat/rules.ts';
import { HeartbeatSweep } from '../checks/heartbeat/sweep.ts';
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
    'end to end: a missed fire opens an incident per enabled environment, a ping closes them; two environments, two rows, two rounds',
    async () => {
      const c = await createCompany(app, 0);
      const secondEnv = await addEnvironment(c);
      const envs = [c.envId, secondEnv].sort();
      const checkId = await addHeartbeat(c, { cron: '* * * * *', tz: 'UTC', grace_min: 1 });
      const engine = new IncidentEngine({ logger: process.env['IT_LOG'] ? createLogger() : silentLogger });
      const sweep = new HeartbeatSweep({ app, system, engine, logger: silentLogger, tickMs: 200, seedEveryMs: 60_000 });
      sweep.start();
      try {
        // the first fire after the creation is missed: no signal by fire + 1 min; the sweep writes it 5 s later
        await waitFor(async () => (await incidents(c, checkId)).length === 2, 150_000, 'the incidents of the missed fire');
        const results = await q(
          c,
          "SELECT env_id, location, outcome, round_at FROM check_results_of_org WHERE check_id = $1 AND outcome = 'fail' ORDER BY env_id",
          [checkId],
        );
        // one row per enabled environment (the disabled one gets none), at the fire instant
        expect(results.map((row) => [row['env_id'], row['location']])).toEqual(envs.map((envId) => [envId, 'heartbeat']));
        const fire = (results[0]?.['round_at'] as Date).getTime();
        expect(fire % MINUTE).toBe(0);
        expect((results[1]?.['round_at'] as Date).getTime()).toBe(fire);
        // one round per environment, decided as a failure, with the heartbeat deadline
        const failed = (await rounds(c, checkId)).filter((row) => (row['at'] as Date).getTime() === fire);
        expect(failed.map((row) => [row['env_id'], row['verdict']])).toEqual(envs.map((envId) => [envId, 'fail']));
        for (const row of failed) {
          expect((row['deadline_at'] as Date).getTime()).toBe(fire + MINUTE + HEARTBEAT_SETTLE_MS + HEARTBEAT_SWEEP_MARGIN_MS);
          expect(row['expected']).toEqual([{ location: 'heartbeat', source: 'agent', offline: false }]);
        }
        expect((await incidents(c, checkId)).map((row) => [row['env_id'], row['status'] === 'resolved'])).toEqual(envs.map((envId) => [envId, false]));

        // A ping within the grace of the next fire satisfies it: the next evaluation writes `ok` for that fire and the round closes the
        // incidents (the first round that does not confirm the failure).
        await q(c, 'INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), checkId, 'ping']);
        await waitFor(
          async () => (await incidents(c, checkId)).every((row) => row['status'] === 'resolved'),
          60_000,
          'the incidents to close after the ping',
        );
        const healthy = (await rounds(c, checkId)).filter((row) => row['verdict'] === 'ok');
        expect(healthy.map((row) => row['env_id']).sort()).toEqual(envs);
        for (const row of healthy) expect((row['at'] as Date).getTime()).toBeGreaterThan(fire);
      } finally {
        await sweep.stop();
      }
    },
    240_000,
  );
});
