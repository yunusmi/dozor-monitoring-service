// The incident engine against the dev stand (slot DOZOR_IT_SLOT, e.g. t050): results -> rounds -> incidents, events, alert rows and
// outbox rows in the transaction of the result writer, and the races of parallel writers.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readSnapshot } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import { INTERIM_ENGINE_PARAMS } from '../incidents/params.ts';
import { RoundSweeper } from '../incidents/sweep.ts';
import type { RunJob } from '../jobs/job.ts';
import { createLogger, type Logger, silentLogger } from '../logger.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, type Company, createCompany, DATABASE, PG_PORT, removeAllChecks, type System, systemDatabase } from './support.ts';

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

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

const INTERVAL_MS = 30_000;
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

/** Slots of the test: recent, on a 30 s grid, so every round is a new one. */
let base = 0;
const slot = (n: number): number => base + n * INTERVAL_MS;

function jobOf(c: Company, checkId: string, location: 'fra' | 'hel' | 'msk', slotAt: number): RunJob {
  return {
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
  };
}

async function schedule(c: Company, checkIds: readonly string[] = c.checkIds): Promise<void> {
  await app.tenant(c.orgId, async ({ query }) => {
    for (const checkId of checkIds) {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
    }
  });
}

/** The processing clock of the engine: a moment after the slot of the round being written (round() moves it). */
let clock = 0;

function writer(now: () => number = () => clock): ResultWriter {
  return new ResultWriter(app, { engine: new IncidentEngine({ logger: process.env['IT_LOG'] ? createLogger() : silentLogger }), now });
}

/** Writes one round of a check: every location in `outcomes`, one after another (or all at once). */
async function round(
  w: ResultWriter,
  c: Company,
  checkId: string,
  n: number,
  outcomes: Partial<Record<'fra' | 'hel' | 'msk', RunResult>>,
  parallel = false,
): Promise<string[]> {
  clock = Math.max(clock, slot(n) + 1_000);
  const writes = Object.entries(outcomes).map(
    ([location, result]) => () => w.write(jobOf(c, checkId, location as 'fra', slot(n)), result, new Date(slot(n) + 100)),
  );
  if (parallel) return Promise.all(writes.map((write) => write()));
  const out: string[] = [];
  for (const write of writes) out.push(await write());
  return out;
}

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

const incidents = (c: Company) =>
  q(c, 'SELECT id, number, status, root_check_id, root_service_id, severity, title, policy_id, closed_round_at FROM incidents ORDER BY number');
const outbox = async (c: Company) =>
  (await q(c, "SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id")).map((r) => r['payload'] as Record<string, unknown>);
const events = async (c: Company, incidentId: string) =>
  (await q(c, 'SELECT type, data FROM incident_events WHERE incident_id = $1 ORDER BY at, type', [incidentId])).map(
    (r) => `${String(r['type'])}${(r['data'] as Record<string, unknown>)['reason'] === undefined ? '' : `:${String((r['data'] as Record<string, unknown>)['reason'])}`}`,
  );
const verdicts = async (c: Company, checkId: string) =>
  (await q(c, 'SELECT verdict FROM check_rounds WHERE check_id = $1 AND env_id = $2 ORDER BY at', [checkId, c.envId])).map((r) => r['verdict']);

async function addService(c: Company, name: string, dependsOn: string | null): Promise<{ serviceId: string; checkId: string }> {
  const serviceId = uuidv7();
  const checkId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, serviceId, name, 'http']);
    await query('INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true)', [
      c.orgId,
      serviceId,
      c.envId,
      `https://${name}.example.com`,
    ]);
    if (dependsOn !== null) {
      await query(
        "INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, 'manual', now())",
        [c.orgId, serviceId, dependsOn],
      );
    }
    await query(
      'INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [c.orgId, checkId, serviceId, 'http', JSON.stringify({ method: 'GET', path: '/health' }), 30, 2_000, ['fra', 'hel']],
    );
  });
  await schedule(c, [checkId]);
  return { serviceId, checkId };
}

beforeEach(() => {
  base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
  clock = 0;
});

describe('incident engine', () => {
  it('opens with the numeric reason of the failing round, not an earlier result', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    const w = writer();
    await round(w, c, check, 0, { fra: fail, hel: fail });
    const bounded: RunResult = {
      ...fail, status: 200, error: 'значение 57, ожидалось не больше 50',
      payload: { code: 'checks.http.json_path_out_of_range' },
    };
    await round(w, c, check, 1, { fra: bounded, hel: bounded });
    expect(await incidents(c)).toMatchObject([{ title: 'gateway: значение 57, ожидалось не больше 50' }]);
  });

  it('opens after flap_n of flap_m confirmed rounds, notifies by the reason, and closes in the database on the first ok round', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    const w = writer();
    await round(w, c, check, 0, { fra: fail, hel: fail });
    expect(await incidents(c)).toHaveLength(0); // 1 of 2: the flapping guard holds
    await round(w, c, check, 1, { fra: fail, hel: fail });
    const [opened] = await incidents(c);
    expect(opened).toMatchObject({ number: 1, status: 'triggered', root_check_id: check, severity: 'critical', title: 'gateway · http' });
    expect(opened?.['policy_id']).toBeNull();
    // No policy is bound: the copy of the admins, readable by core/oncall (version 1, never {}).
    const [copy] = await q(c, 'SELECT escalation_policy_snapshot FROM incidents');
    expect(readSnapshot(copy?.['escalation_policy_snapshot'])).toMatchObject({ policyId: 'admins', version: 1, repeatTimes: 0 });
    expect(await events(c, String(opened?.['id']))).toEqual(['notified:opened', 'opened']);
    expect(await outbox(c)).toEqual([
      expect.objectContaining({ incidentId: opened?.['id'], reason: 'opened', audience: 'step0', severity: 'critical' }),
    ]);
    // Still failing: the incident is updated, not opened again (unique open incident); the repeat waits its cooldown.
    await round(w, c, check, 2, { fra: fail, hel: fail });
    expect(await incidents(c)).toHaveLength(1);
    expect(await outbox(c)).toHaveLength(1);
    // A round the quorum does not confirm closes it (Q-43): one location of two.
    await round(w, c, check, 3, { fra: fail, hel: ok });
    const [closed] = await incidents(c);
    expect(closed).toMatchObject({ status: 'resolved' });
    expect((closed?.['closed_round_at'] as Date).getTime()).toBe(slot(3));
    expect((await outbox(c)).map((m) => m['reason'])).toEqual(['opened', 'recovery']);
    expect(await events(c, String(closed?.['id']))).toEqual(['notified:opened', 'opened', 'notified:recovery', 'resolved:auto']);
    expect(await verdicts(c, check)).toEqual(['fail', 'fail', 'fail', 'unconfirmed']);
    const [cursor] = await q(c, 'SELECT last_round_at FROM round_cursors WHERE check_id = $1', [check]);
    expect((cursor?.['last_round_at'] as Date).getTime()).toBe(slot(3));
  });

  it('decides a round when the last of its results is stored, also when they are written at once (due-row lock)', async () => {
    const c = await createCompany(app, 1, ['fra', 'hel', 'msk']);
    await schedule(c);
    const check = c.checkIds[0]!;
    const w = writer();
    for (let n = 0; n < 8; n += 1) {
      const outcomes = await round(w, c, check, n, { fra: fail, hel: fail, msk: fail }, true);
      expect(outcomes).toEqual(['written', 'written', 'written']);
    }
    // Without the lock two writers of one round do not see each other's result and the round waits for its deadline.
    expect(await verdicts(c, check)).toEqual(Array.from({ length: 8 }, () => 'fail'));
    const list = await incidents(c);
    expect(list).toHaveLength(1);
    expect((await outbox(c)).filter((m) => m['reason'] === 'opened')).toHaveLength(1);
  });

  it('gives openings of one company distinct numbers when they happen at once (company row lock)', async () => {
    const c = await createCompany(app, 6);
    await schedule(c);
    const w = writer();
    for (const check of c.checkIds) await round(w, c, check, 0, { fra: fail, hel: fail });
    // The second failing round of six checks at once: six openings in parallel.
    const settled = await Promise.allSettled(c.checkIds.map((check) => round(w, c, check, 1, { fra: fail, hel: fail }, true)));
    // Without the lock two openings take the same number: unique_violation (incidents_number_key), which is not a conflict.
    const codes = settled.flatMap((s) => (s.status === 'rejected' ? [String((s.reason as { code?: unknown }).code)] : []));
    expect(codes).toEqual([]);
    const list = await incidents(c);
    expect(list.map((i) => i['number'])).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('groups the alert of a dependent service into the incident of its failed dependency', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const db = await addService(c, 'database', null);
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        "INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, 'manual', now())",
        [c.orgId, c.serviceId, db.serviceId],
      );
    });
    const w = writer();
    for (const n of [0, 1]) await round(w, c, db.checkId, n, { fra: fail, hel: fail });
    for (const n of [0, 1]) await round(w, c, c.checkIds[0]!, n, { fra: fail, hel: fail });
    const list = await incidents(c);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ root_check_id: db.checkId });
    const alerts = await q(c, 'SELECT check_id, count FROM incident_alerts WHERE incident_id = $1 ORDER BY first_at', [list[0]?.['id']]);
    expect(alerts.map((a) => a['check_id']).sort()).toEqual([db.checkId, c.checkIds[0]].sort());
    expect(await events(c, String(list[0]?.['id']))).toContain('grouped');
  });

  it('a dependency closing while a dependent alert joins it: the alert ends up in exactly one place', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      clock = 0;
      const c = await createCompany(app, 1);
      await schedule(c);
      const db = await addService(c, `database-${attempt}`, null);
      await app.tenant(c.orgId, async ({ query }) => {
        await query(
          "INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, 'manual', now())",
          [c.orgId, c.serviceId, db.serviceId],
        );
      });
      const w = writer();
      for (const n of [0, 1]) await round(w, c, db.checkId, n, { fra: fail, hel: fail });
      await round(w, c, c.checkIds[0]!, 0, { fra: fail, hel: fail });
      // At once: the dependency recovers (closes its incident) and the dependent check confirms its failure (groups or opens).
      const outcomes = await Promise.all([
        round(w, c, db.checkId, 2, { fra: ok, hel: ok }, true),
        round(w, c, c.checkIds[0]!, 1, { fra: fail, hel: fail }, true),
      ]);
      expect(outcomes.flat().every((o) => o === 'written')).toBe(true);
      const list = await incidents(c);
      const root = list.find((i) => i['root_check_id'] === db.checkId);
      expect(root).toMatchObject({ status: 'resolved' });
      const own = list.filter((i) => i['root_check_id'] === c.checkIds[0]);
      const grouped = await q(c, 'SELECT 1 FROM incident_alerts WHERE incident_id = $1 AND check_id = $2', [root?.['id'], c.checkIds[0]]);
      // Grouped into the root before it closed, or its own incident after: never both, never neither.
      expect(own.length + grouped.length).toBe(1);
    }
  });

  it('the round sweep decides a round whose location stays silent once its deadline has passed', async () => {
    const c = await createCompany(app, 1, ['fra', 'hel']);
    await schedule(c);
    const check = c.checkIds[0]!;
    let now = slot(0) + 1_000;
    const w = writer(() => now);
    await round(w, c, check, 0, { fra: ok });
    expect(await verdicts(c, check)).toEqual([null]);
    const sweeper = new RoundSweeper({ system, app, engine: new IncidentEngine(), logger: silentLogger, now: () => now });
    await sweeper.tick();
    expect(await verdicts(c, check)).toEqual([null]); // before the deadline
    now = slot(0) + INTERVAL_MS + 2_000 + INTERIM_ENGINE_PARAMS.roundSlackMs + 1;
    expect(await sweeper.tick()).toBeGreaterThanOrEqual(1);
    // hel never reported: with one of two locations ok the round cannot confirm a failure, and too few reported (Q-55 reading).
    expect(await verdicts(c, check)).toEqual(['blind']);
  });

  it('copies the bound escalation policy into a new incident and arms its timer with the wait after step 0', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const policyId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, $3, 0, 15, 1)', [
        c.orgId,
        policyId,
        'Default',
      ]);
      await query('INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, 0, 5, $4), ($1, $5, $3, 1, 0, $6)', [
        c.orgId,
        uuidv7(),
        policyId,
        JSON.stringify([{ type: 'user', id: uuidv7() }]),
        uuidv7(),
        JSON.stringify([{ type: 'channel', id: uuidv7() }]),
      ]);
      await query('INSERT INTO policy_bindings (org_id, id, policy_id, service_id) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), policyId, c.serviceId]);
    });
    const w = writer();
    for (const n of [0, 1]) await round(w, c, c.checkIds[0]!, n, { fra: fail, hel: fail });
    const [row] = await q(c, 'SELECT policy_id, escalate_at, escalation_policy_snapshot FROM incidents');
    expect(row?.['policy_id']).toBe(policyId);
    expect((row?.['escalate_at'] as Date).getTime()).toBe(slot(1) + 1_000 + 5 * 60_000);
    expect(readSnapshot(row?.['escalation_policy_snapshot'])).toMatchObject({ policyId, version: 1, repeatPauseMin: 15 });
  });

  it('a cursor a day in the future (a clock that jumped) does not stop new rounds', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    await q(c, 'INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4)', [
      c.orgId,
      check,
      c.envId,
      new Date(slot(0) + 86_400_000),
    ]);
    const w = writer();
    for (const n of [0, 1]) await round(w, c, check, n, { fra: fail, hel: fail });
    expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
    expect(await incidents(c)).toHaveLength(1);
  });

  it('an undecidable round is closed as blind: the next round is decided and the sweep does not find it again', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    // A round whose expected list is broken (core: round.expected).
    await q(c, 'INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $5, $6::jsonb)', [
      c.orgId,
      check,
      c.envId,
      new Date(slot(0)),
      new Date(slot(0) + 1_000),
      '[]',
    ]);
    const w = writer();
    await round(w, c, check, 1, { fra: fail, hel: fail });
    expect(await verdicts(c, check)).toEqual(['blind', 'fail']);
    await round(w, c, check, 2, { fra: fail, hel: fail });
    expect(await incidents(c)).toHaveLength(1);
    const due = await system.system(async ({ query }) =>
      query('SELECT 1 FROM check_rounds WHERE check_id = $1 AND verdict IS NULL', [check]),
    );
    expect(due).toHaveLength(0);
  });

  it('a late result of a round older than the cursor creates no round and changes nothing', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    const w = writer();
    for (const n of [1, 2]) await round(w, c, check, n, { fra: fail, hel: fail });
    expect(await incidents(c)).toHaveLength(1);
    expect(await round(w, c, check, 0, { fra: ok, hel: ok })).toEqual(['written', 'written']);
    expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
    expect(await incidents(c)).toMatchObject([{ status: 'triggered' }]);
  });

  it('opens no incident in an environment that is not one of the service (T1), but decides its rounds', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    const envId = uuidv7();
    await q(c, "INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, 'Lab', 'lab', false)", [c.orgId, envId]);
    const w = writer();
    const outside = { ...c, envId };
    for (const n of [0, 1]) await round(w, outside, check, n, { fra: fail, hel: fail });
    expect(await verdicts(outside, check)).toEqual(['fail', 'fail']);
    expect(await incidents(c)).toHaveLength(0);
    expect(await outbox(c)).toHaveLength(0);
  });

  it('opens under the maintenance label in a window and notifies nobody; a failure after the window lifts it and sends step 0', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    await q(
      c,
      `INSERT INTO maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts)
       VALUES ($1, $2, 'Upgrade', $3, $4, $5, '', true)`,
      [c.orgId, uuidv7(), new Date(slot(0) - 1_000), new Date(slot(2)), [c.serviceId]],
    );
    const w = writer();
    for (const n of [0, 1]) await round(w, c, check, n, { fra: fail, hel: fail });
    const [labelled] = await q(c, 'SELECT id, maintenance FROM incidents');
    expect(labelled?.['maintenance']).toBe(true);
    expect(await outbox(c)).toHaveLength(0);
    await round(w, c, check, 3, { fra: fail, hel: fail });
    const [lifted] = await q(c, 'SELECT maintenance FROM incidents');
    expect(lifted?.['maintenance']).toBe(false);
    expect(await outbox(c)).toEqual([expect.objectContaining({ reason: 'maintenance_ended', audience: 'step0' })]);
  });

  it('a result dated in the future creates no round and never moves the cursor past the real rounds after it', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0]!;
    const w = writer();
    clock = slot(0) + 1_000;
    const ahead = slot(0) + 86_400_000;
    // A result of a scheduler whose clock jumped a day ahead, and a round row left from such a time.
    expect(await w.write(jobOf(c, check, 'fra', ahead), fail, new Date(ahead))).toBe('written');
    await q(c, 'INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $5, $6::jsonb)', [
      c.orgId,
      check,
      c.envId,
      new Date(ahead + INTERVAL_MS),
      new Date(ahead + 2 * INTERVAL_MS),
      JSON.stringify([{ location: 'fra', source: 'cloud', offline: false }]),
    ]);
    for (const n of [0, 1]) await round(w, c, check, n, { fra: fail, hel: fail });
    const rows = await q(c, 'SELECT at, verdict FROM check_rounds WHERE check_id = $1 ORDER BY at', [check]);
    expect(rows.map((r) => [(r['at'] as Date).getTime(), r['verdict']])).toEqual([
      [slot(0), 'fail'],
      [slot(1), 'fail'],
      [ahead + INTERVAL_MS, null],
    ]);
    const [cursor] = await q(c, 'SELECT last_round_at FROM round_cursors WHERE check_id = $1', [check]);
    expect((cursor?.['last_round_at'] as Date).getTime()).toBe(slot(1));
    expect(await incidents(c)).toHaveLength(1);
  });

  describe('an opening and an archive of its environment at once (T-279)', () => {
    /**
     * What the side transaction does under the company row: archive the environment as the API does (archived_at = now()), take the
     * environment out of the service, or nothing.
     */
    type Side = 'archive' | 'unbind' | 'nothing';

    /**
     * A side transaction that holds the company row FOR NO KEY UPDATE (the API's serialiseCompany) and makes its change under that lock,
     * until `release` is called. Resolves once the row is held.
     */
    async function holdCompany(c: Company, side: Side): Promise<{ release: () => void; done: Promise<void> }> {
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = (): void => undefined;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      const done = app.tenant(c.orgId, async ({ query }) => {
        await query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [c.orgId]);
        if (side === 'archive') await query('UPDATE environments SET archived_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, c.envId]);
        if (side === 'unbind') await query('DELETE FROM service_envs WHERE org_id = $1 AND service_id = $2 AND env_id = $3', [c.orgId, c.serviceId, c.envId]);
        held();
        await released;
      });
      await Promise.race([
        holding,
        done.then(() => {
          throw new Error('the side transaction ended before it held the company row');
        }),
      ]);
      return { release, done };
    }

    /**
     * Waits until a backend of this run (application_name worker-it) waits for a lock. The sql guard of the database client refuses pg_*
     * relations: a plain connection of the app role (pg of the database package) reads pg_stat_activity, as janitor/scopes.integration.ts.
     */
    async function waitForLockWait(): Promise<void> {
      const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'database', 'package.json'));
      const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
      const client = new Client({ connectionString: `postgresql://dozor_app:dev-only-app@127.0.0.1:${PG_PORT}/${DATABASE}` });
      await client.connect();
      try {
        const until = Date.now() + 15_000;
        for (;;) {
          const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'worker-it'");
          if ((rows[0]?.n ?? 0) > 0) return;
          if (Date.now() > until) throw new Error('the opening never waited for the company row');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } finally {
        await client.end();
      }
    }

    /**
     * The confirming round of an opening written while the side transaction holds the company row; it waits for it, then commits. The
     * warnings of the engine are returned with their reasons.
     */
    async function openWhileHeld(side: Side): Promise<{ c: Company; check: string; warnings: string[] }> {
      const c = await createCompany(app, 1);
      await schedule(c);
      const check = c.checkIds[0]!;
      const warnings: string[] = [];
      const logger: Logger = { ...silentLogger, warn: (event, fields) => warnings.push(`${event}:${String(fields?.['reason'])}`) };
      const w = new ResultWriter(app, { engine: new IncidentEngine({ logger }), now: () => clock });
      await round(w, c, check, 0, { fra: fail, hel: fail });
      const held = await holdCompany(c, side);
      const written = round(w, c, check, 1, { fra: fail, hel: fail });
      try {
        // The opening has read the place (the change is not committed) and now waits for the company row.
        await waitForLockWait();
      } finally {
        held.release();
        await held.done;
      }
      expect(await written).toEqual(['written', 'written']);
      return { c, check, warnings };
    }

    /** Nothing of an incident was written; the rounds were decided. */
    async function openedNothing(c: Company, check: string): Promise<void> {
      expect(await incidents(c)).toHaveLength(0);
      expect(await outbox(c)).toHaveLength(0);
      expect(await q(c, 'SELECT 1 FROM incident_alerts')).toHaveLength(0);
      expect(await q(c, 'SELECT 1 FROM incident_events')).toHaveLength(0);
      expect(await verdicts(c, check)).toEqual(['fail', 'fail']);
    }

    it('an opening that waited for the archive of its environment opens nothing there, and its round is decided', async () => {
      const { c, check, warnings } = await openWhileHeld('archive');
      await openedNothing(c, check);
      expect(warnings).toEqual(['incident.open_refused:env_archived']);
    });

    it('an opening that waited while its environment was taken out of the service opens nothing (T1 read again under the lock)', async () => {
      const { c, check, warnings } = await openWhileHeld('unbind');
      await openedNothing(c, check);
      expect(warnings).toEqual(['incident.open_refused:env_not_in_service']);
    });

    it('an opening that waited for the company row of another writer that archived nothing opens as usual', async () => {
      const { c, check, warnings } = await openWhileHeld('nothing');
      expect(warnings).toEqual([]);
      const [opened] = await incidents(c);
      expect(opened).toMatchObject({ number: 1, status: 'triggered', root_check_id: check });
      expect(await events(c, String(opened?.['id']))).toEqual(['notified:opened', 'opened']);
      // T-212: stamped with the plan base of the new incident, without a decision instant (the engine clock is not the database clock).
      const messages = await outbox(c);
      expect(messages).toEqual([expect.objectContaining({ incidentId: opened?.['id'], reason: 'opened', audience: 'step0', planBase: 0 })]);
      expect(messages[0]).not.toHaveProperty('at');
      expect(await q(c, 'SELECT check_id FROM incident_alerts')).toEqual([{ check_id: check }]);
    });
  });

  it('the copy of an incident without a policy names the owners and the admins who may see its environment', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const [owner, wide, here, elsewhere, engineer] = Array.from({ length: 5 }, () => uuidv7());
    // A membership row may only be inserted by the user who joins (tenant_join), so each member joins in its own scope.
    const member = (userId: string, role: string, scope: readonly string[]) =>
      app.tenant(c.orgId, { userId }, async ({ query }) => {
        await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [
          userId,
          `${userId}@example.invalid`,
        ]);
        await query('INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, $4, $5)', [
          c.orgId,
          userId,
          role,
          scope.length === 0 ? 'all' : 'list',
          scope,
        ]);
      });
    await member(owner!, 'owner', []);
    await member(wide!, 'admin', []);
    await member(here!, 'admin', [c.envId]);
    await member(elsewhere!, 'admin', [c.disabledEnvId]);
    await member(engineer!, 'engineer', []);
    const w = writer();
    for (const n of [0, 1]) await round(w, c, c.checkIds[0]!, n, { fra: fail, hel: fail });
    const [row] = await q(c, 'SELECT escalation_policy_snapshot FROM incidents');
    const copy = readSnapshot(row?.['escalation_policy_snapshot']);
    const targets = copy.levels[0]?.targets.map((t) => (t.type === 'user' ? t.userId : t.type));
    expect(targets).toEqual([owner, ...[wide, here].sort()]);
  });
});
