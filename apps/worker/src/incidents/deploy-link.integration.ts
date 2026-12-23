// T-379 against the dev stand (slot DOZOR_IT_SLOT, e.g. t379a): an incident the engine opens within the window after a deploy of a
// related service in its environment gets the note "possibly caused by deploy X" (BUSINESS_LOGIC 10) in the statement of the opening,
// from the start of the incident; the 30-minute boundary, related services, environment, company, the races with a deploy being stored
// (the fence of deploy-link.ts), redelivered results and two workers, a rollback, and parameters core refuses.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { uuidv7 } from '@dozor/database/client';
import { insertResults } from '@dozor/database/models/ops';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, DATABASE, removeAllChecks, type System, systemDatabase } from '../integration/support.ts';
import type { RunJob } from '../jobs/job.ts';
import { type Logger, silentLogger } from '../logger.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { IncidentEngine } from './engine.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';
import { IncidentStore, lockCheckDue } from './store.ts';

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
const MIN = 60_000;
const WINDOW = INTERIM_ENGINE_PARAMS.deployLinkWindowMs;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

const q = async (c: Pick<Company, 'orgId'>, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

async function schedule(c: Company, checkId: string): Promise<void> {
  await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
}

/** A service of the company in its environment, optionally depending on `dependsOn` (confirmed or only suggested by traffic). */
async function addService(c: Company, name: string, dependsOn: { id: string; confirmed: boolean } | null = null): Promise<string> {
  const serviceId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, serviceId, name, 'http']);
    await query('INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true)', [c.orgId, serviceId, c.envId, `https://${name}.example.com`]);
  });
  if (dependsOn !== null) await dependency(c, serviceId, dependsOn.id, dependsOn.confirmed);
  return serviceId;
}

async function dependency(c: Company, serviceId: string, dependsOnId: string, confirmed: boolean): Promise<void> {
  await q(c, `INSERT INTO service_deps (org_id, service_id, depends_on_id, source, confirmed_at) VALUES ($1, $2, $3, $4, ${confirmed ? 'now()' : 'NULL'})`, [
    c.orgId,
    serviceId,
    dependsOnId,
    confirmed ? 'manual' : 'traffic',
  ]);
}

/** A deploy as the API stores it (`at` is the time of the database); its id and `at` in ms (as the engine and the API read it). */
async function deploy(c: Pick<Company, 'orgId'>, serviceId: string, envId: string, version: string): Promise<{ id: string; at: number }> {
  const id = uuidv7();
  const [row] = await q(c, "INSERT INTO deploys (org_id, id, env_id, service_id, version, deployed_by, source) VALUES ($1, $2, $3, $4, $5, 'ci-bot', 'ci') RETURNING at", [
    c.orgId,
    id,
    envId,
    serviceId,
    version,
  ]);
  const at = row?.['at'];
  if (!(at instanceof Date)) throw new Error('the deploy has no time');
  return { id, at: at.getTime() };
}

function jobOf(c: Company, checkId: string, location: 'fra' | 'hel', slotAt: number): RunJob {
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

/**
 * Two rounds on the 30 s grid before `startedAt`: the second one opens the incident at exactly `startedAt` (the engine clock), 2 to 32 s
 * after its slot, well before its deadline (slot + 52 s), so its first result does not decide it alone.
 */
function slotsBefore(startedAt: number): [number, number] {
  const second = Math.floor((startedAt - 2_000) / INTERVAL_MS) * INTERVAL_MS;
  return [second - INTERVAL_MS, second];
}

const writer = (now: number, engine = new IncidentEngine({ logger: silentLogger })): ResultWriter => new ResultWriter(app, { engine, now: () => now });

/** Writes the results of one round of both locations, one after another, at the engine clock `now`. */
async function round(c: Company, checkId: string, slotAt: number, now: number, engine?: IncidentEngine): Promise<void> {
  const w = writer(now, engine);
  for (const location of ['fra', 'hel'] as const) expect(await w.write(jobOf(c, checkId, location, slotAt), fail, new Date(slotAt + 100))).toBe('written');
}

/** The first round, then the opening round at exactly `startedAt`. */
async function openAt(c: Company, checkId: string, startedAt: number, engine?: IncidentEngine): Promise<void> {
  const [first, second] = slotsBefore(startedAt);
  await round(c, checkId, first, first + 1_000, engine);
  await round(c, checkId, second, startedAt, engine);
}

async function theIncident(c: Company): Promise<{ id: string; startedAt: number }> {
  const rows = await q(c, 'SELECT id, started_at FROM incidents');
  expect(rows).toHaveLength(1);
  const started = rows[0]?.['started_at'];
  return { id: String(rows[0]?.['id']), startedAt: started instanceof Date ? started.getTime() : Number.NaN };
}

const notes = async (c: Company, incidentId: string): Promise<unknown[]> =>
  (await q(c, "SELECT data FROM incident_events WHERE incident_id = $1 AND type = 'note' ORDER BY at, id", [incidentId])).map((r) => r['data']);

const realtimeTypes = async (c: Company): Promise<string[]> =>
  (await q(c, "SELECT payload->'event'->>'type' AS type FROM outbox WHERE kind = 'realtime' AND payload->'event'->>'type' LIKE 'incident.%' ORDER BY id")).map((r) =>
    String(r['type']),
  );

const noted = (d: { id: string }, version: string) => ({ kind: 'possible_deploy', deployId: d.id, version });

/** Waits until a session of the app pool waits for a row lock (a plain connection: the scope refuses catalog names). */
async function waitForLockWait(): Promise<void> {
  const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'database', 'package.json'));
  const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}` });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'worker-it'");
      if ((rows[0]?.n ?? 0) > 0) return;
      if (Date.now() > until) throw new Error('nobody waited for the fence');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

/** A gate a transaction waits at until the test opens it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function company(): Promise<{ c: Company; check: string }> {
  const c = await createCompany(app, 1);
  const check = c.checkIds[0] ?? '';
  await schedule(c, check);
  return { c, check };
}

describe('the deploy link at the opening (BUSINESS_LOGIC 10, T-379)', () => {
  it('a deploy of the service exactly 30 min before the start: linked in the statement of the opening, announced by incident.opened', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    await openAt(c, check, d.at + WINDOW);
    const incident = await theIncident(c);
    expect(incident.startedAt).toBe(d.at + WINDOW);
    expect(await notes(c, incident.id)).toEqual([noted(d, '2.4.1')]);
    // the note is part of the opening: no event of its own, the opened event announces the incident with its timeline
    expect(await realtimeTypes(c)).toEqual(['incident.opened']);
    // the note was written with the opened event, in the same instant: the engine clock of the opening, the started_at of the row (T-196),
    // 30 min after the database time of the deploy, so the default of the column (the time of the database) would differ
    const timeline = await q(c, "SELECT type, at FROM incident_events WHERE incident_id = $1 AND type IN ('opened', 'note')", [incident.id]);
    expect(timeline.map((r) => r['type']).sort()).toEqual(['note', 'opened']);
    const instants = timeline.map((r) => (r['at'] instanceof Date ? r['at'].getTime() : Number.NaN));
    expect(new Set(instants).size).toBe(1);
    const opened = timeline.find((r) => r['type'] === 'opened');
    expect(opened?.['at'] instanceof Date ? opened['at'].getTime() : Number.NaN).toBe(incident.startedAt);
  });

  it('just over 30 min (one millisecond): not linked, the incident opens as before', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    await openAt(c, check, d.at + WINDOW + 1);
    const incident = await theIncident(c);
    expect(await notes(c, incident.id)).toEqual([]);
    expect(await realtimeTypes(c)).toEqual(['incident.opened']);
  });

  it('a deploy after the start is not linked at the opening (the deploy API links back later)', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    await openAt(c, check, d.at - 1);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([]);
  });

  it('related services: a dependency, also one only suggested, links; a dependent or an unrelated service does not; the latest wins', async () => {
    const { c, check } = await company();
    const db = await addService(c, 'db');
    const cache = await addService(c, 'cache');
    await dependency(c, c.serviceId, db, true);
    await dependency(c, c.serviceId, cache, false);
    // web depends on the gateway: a deploy of web is no cause of an incident of the gateway
    const web = await addService(c, 'web', { id: c.serviceId, confirmed: true });
    const other = await addService(c, 'billing');
    const dDb = await deploy(c, db, c.envId, 'db-1');
    const dCache = await deploy(c, cache, c.envId, 'cache-7');
    await deploy(c, web, c.envId, 'web-3');
    const last = await deploy(c, other, c.envId, 'billing-9');
    expect(dCache.at).toBeGreaterThanOrEqual(dDb.at);
    await openAt(c, check, last.at + MIN);
    // the suggested dependency (cache) is the latest related deploy; the newer ones of web and billing are not related
    expect(await notes(c, (await theIncident(c)).id)).toEqual([noted(dCache, 'cache-7')]);
  });

  it('a dependency deploy alone links (confirmed)', async () => {
    const { c, check } = await company();
    const db = await addService(c, 'db');
    await dependency(c, c.serviceId, db, true);
    const d = await deploy(c, db, c.envId, 'db-1');
    await openAt(c, check, d.at + 5 * MIN);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([noted(d, 'db-1')]);
  });

  it('environment scope: a deploy of the same service in another environment is not linked', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.disabledEnvId, 'stage-1');
    await openAt(c, check, d.at + MIN);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([]);
  });

  it('another company: its deploy at the same moment links nothing, and its deploys are never read (org_id and RLS)', async () => {
    const { c, check } = await company();
    const b = await createCompany(app, 0);
    const foreign = await deploy(b, b.serviceId, b.envId, 'b-1');
    await openAt(c, check, foreign.at + MIN);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([]);
    // asked for B's own service and environment in A's scope: the root is named, nothing of B is read
    const read = await app.tenant(c.orgId, async ({ query }) => new IncidentStore(query, c.orgId, uuidv7).deployCandidates(b.envId, b.serviceId, foreign.at + MIN, WINDOW));
    expect(read.deploys).toEqual([]);
    expect([...read.related]).toEqual([b.serviceId]);
    // and in B's scope the same read finds it
    const own = await app.tenant(b.orgId, async ({ query }) => new IncidentStore(query, b.orgId, uuidv7).deployCandidates(b.envId, b.serviceId, foreign.at + MIN, WINDOW));
    expect(own.deploys.map((x) => x.id)).toEqual([foreign.id]);
  });

  /** An opening while a deploy request has stored its deploy and not committed yet; `likeTheApi`: the request holds the API's FOR SHARE. */
  async function openingDuringDeploy(likeTheApi: boolean): Promise<{ c: Company; d: { id: string; at: number }; waited: boolean }> {
    const { c, check } = await company();
    const hold = gate();
    const stored: { value: { id: string; at: number } | null } = { value: null };
    const inFlight = gate();
    const request = app.tenant(c.orgId, async ({ query }) => {
      if (likeTheApi) await query('SELECT env_id FROM service_envs WHERE org_id = $1 AND service_id = $2 ORDER BY env_id FOR SHARE', [c.orgId, c.serviceId]);
      const id = uuidv7();
      const [row] = await query(
        "INSERT INTO deploys (org_id, id, env_id, service_id, version, deployed_by, source) VALUES ($1, $2, $3, $4, '3.0.0', 'ci-bot', 'ci') RETURNING at",
        [c.orgId, id, c.envId, c.serviceId],
      );
      const at = row?.['at'];
      stored.value = { id, at: at instanceof Date ? at.getTime() : Number.NaN };
      inFlight.open();
      await hold.wait;
    });
    await inFlight.wait;
    const d = stored.value ?? { id: '', at: Number.NaN };
    const startedAt = d.at + MIN;
    const [first, second] = slotsBefore(startedAt);
    await round(c, check, first, first + 1_000);
    const w = writer(startedAt);
    expect(await w.write(jobOf(c, check, 'fra', second), fail, new Date(second + 100))).toBe('written');
    // the last result of the round opens
    const opening = w.write(jobOf(c, check, 'hel', second), fail, new Date(second + 100));
    let waited = false;
    if (likeTheApi) {
      await waitForLockWait();
      waited = true;
      expect(await q(c, 'SELECT 1 FROM incidents')).toHaveLength(0);
    } else {
      expect(await opening).toBe('written');
    }
    hold.open();
    await request;
    expect(await opening).toBe('written');
    return { c, d, waited };
  }

  it('a deploy being stored while the incident opens: the opening waits for it (the fence) and links it', async () => {
    const { c, d, waited } = await openingDuringDeploy(true);
    expect(waited).toBe(true);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([noted(d, '3.0.0')]);
  });

  it('control: without the lock of the deploy request nothing makes the opening wait, and its read alone misses the deploy', async () => {
    // what the fence prevents: the read of an opening does not see a deploy that is not committed yet
    const { c } = await openingDuringDeploy(false);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([]);
  });

  it('an incident being opened while a deploy request starts: the request waits for the opening, then sees the incident (the API links back)', async () => {
    const { c, check } = await company();
    const startedAt = Date.now();
    const [first, second] = slotsBefore(startedAt);
    await round(c, check, first, first + 1_000);
    expect(await writer(startedAt).write(jobOf(c, check, 'fra', second), fail, new Date(second + 100))).toBe('written');
    const hold = gate();
    const opened = gate();
    const engine = new IncidentEngine({ logger: silentLogger });
    const opening = app.tenant(c.orgId, async ({ query }) => {
      expect(await lockCheckDue(query, c.orgId, check)).toBe(true);
      await insertResults(query, c.orgId, [
        { time: new Date(second + 100), checkId: check, envId: c.envId, location: 'hel', roundAt: new Date(second), outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null },
      ]);
      expect((await engine.afterResult({ query, orgId: c.orgId }, { checkId: check, envId: c.envId, roundAt: second }, startedAt)).opened).toBe(1);
      opened.open();
      await hold.wait;
    });
    await opened.wait;
    // the deploy request (as the API): its FOR SHARE waits for the fence of the opening; afterwards a later statement sees the incident
    const request = app.tenant(c.orgId, async ({ query }) => {
      await query('SELECT env_id FROM service_envs WHERE org_id = $1 AND service_id = $2 ORDER BY env_id FOR SHARE', [c.orgId, c.serviceId]);
      return (await query('SELECT id FROM incidents WHERE org_id = $1 AND env_id = $2', [c.orgId, c.envId])).length;
    });
    await waitForLockWait();
    hold.open();
    await opening;
    expect(await request).toBe(1);
  });

  it('redelivered results and two workers: one incident, ONE note', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    const startedAt = d.at + 10 * MIN;
    const [first, second] = slotsBefore(startedAt);
    await round(c, check, first, first + 1_000);
    const job = (location: 'fra' | 'hel'): RunJob => jobOf(c, check, location, second);
    const at = new Date(second + 100);
    const outcomes = await Promise.all([
      writer(startedAt).write(job('fra'), fail, at),
      writer(startedAt).write(job('hel'), fail, at),
      writer(startedAt).write(job('hel'), fail, at),
      writer(startedAt).write(job('fra'), fail, at),
    ]);
    expect(outcomes.filter((o) => o === 'written')).toHaveLength(2);
    expect(await writer(startedAt).write(job('hel'), fail, at)).toBe('duplicate');
    expect(await notes(c, (await theIncident(c)).id)).toEqual([noted(d, '2.4.1')]);
    expect(await q(c, "SELECT 1 FROM incident_events WHERE type = 'note'")).toHaveLength(1);
  });

  it('an opening that rolls back leaves no note; the retry links once', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    const startedAt = d.at + MIN;
    const [first, second] = slotsBefore(startedAt);
    await round(c, check, first, first + 1_000);
    expect(await writer(startedAt).write(jobOf(c, check, 'fra', second), fail, new Date(second + 100))).toBe('written');
    const engine = new IncidentEngine({ logger: silentLogger });
    await expect(
      app.tenant(c.orgId, async ({ query }) => {
        expect(await lockCheckDue(query, c.orgId, check)).toBe(true);
        await insertResults(query, c.orgId, [
          { time: new Date(second + 100), checkId: check, envId: c.envId, location: 'hel', roundAt: new Date(second), outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null },
        ]);
        expect((await engine.afterResult({ query, orgId: c.orgId }, { checkId: check, envId: c.envId, roundAt: second }, startedAt)).opened).toBe(1);
        expect(await query("SELECT 1 FROM incident_events WHERE type = 'note'")).toHaveLength(1);
        throw new Error('crash');
      }),
    ).rejects.toThrow('crash');
    expect(await q(c, "SELECT 1 FROM incident_events WHERE type = 'note'")).toHaveLength(0);
    expect(await writer(startedAt).write(jobOf(c, check, 'hel', second), fail, new Date(second + 100))).toBe('written');
    expect(await notes(c, (await theIncident(c)).id)).toEqual([noted(d, '2.4.1')]);
  });

  it('a window core refuses: logged at error level, the incident opens without a link (a hint never stops an opening)', async () => {
    const { c, check } = await company();
    const d = await deploy(c, c.serviceId, c.envId, '2.4.1');
    const logged: string[] = [];
    const logger: Logger = { info: () => undefined, warn: () => undefined, error: (event) => logged.push(event) };
    const engine = new IncidentEngine({ logger, params: { ...INTERIM_ENGINE_PARAMS, deployLinkWindowMs: Number.NaN } });
    await openAt(c, check, d.at + MIN, engine);
    expect(await notes(c, (await theIncident(c)).id)).toEqual([]);
    expect(logged).toEqual(['incident.deploy_link_invalid']);
  });
});
