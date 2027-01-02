// Integration tests of the worker against the dev stand (infra/dev/README.md): the slot database dozor_<slot> (migrated by the global
// setup), the RabbitMQ vhost slot_<slot> and Redis with keys under a prefix of the run. DOZOR_IT_SLOT picks the slot (default t035);
// a slot belongs to one run at a time. Development passwords only (they are public in dev.compose.yml and the README).
import { randomUUID } from 'node:crypto';
import {
  type AppDatabase,
  createAppDatabase,
  createSystemDatabase,
  type DatabaseOptions,
  type SystemDatabase,
  uuidv7,
} from '@dozor/database/client';
import { connect, type ChannelModel } from 'amqplib';
import { Redis } from 'ioredis';
import { Broker } from '../amqp/broker.ts';
import { assertTopology, DEAD_QUEUE, RETRY_QUEUES, runQueue } from '../amqp/topology.ts';
import { decodeJob, type RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { CLOUD_REGIONS } from '@dozor/contracts/common';

export const SLOT = process.env['DOZOR_IT_SLOT'] ?? 't035';
if (!/^t[0-9]{3}[a-z]?$/.test(SLOT)) throw new Error('DOZOR_IT_SLOT must look like t035 or t035b');
export const DATABASE = `dozor_${SLOT}`;
const HOST = '127.0.0.1';
/** The Postgres port of the stand: DOZOR_DEV_PG_PORT when the stand was started with that override (infra/dev/README.md), else 54329. */
export const PG_PORT = /^\d{1,5}$/.test(process.env['DOZOR_DEV_PG_PORT'] ?? '') ? Number(process.env['DOZOR_DEV_PG_PORT']) : 54329;
export const AMQP_URL = `amqp://slot_${SLOT}:dev-only-rabbit-${SLOT}@${HOST}:56729/slot_${SLOT}`;
export const REDIS_URL = `redis://:dev-only-redis@${HOST}:63799`;
export const OWNER_URL = `postgresql://dozor_owner:dev-only-owner@${HOST}:${PG_PORT}/${DATABASE}`;

const options = (user: string, password: string, applicationName: string): DatabaseOptions => ({
  host: HOST,
  port: PG_PORT,
  user,
  password,
  database: DATABASE,
  tls: false,
  poolMax: 5,
  acquireTimeoutMs: 10_000,
  connectTimeoutMs: 5_000,
  scopeTimeoutMs: 30_000,
  applicationName,
});

const noModels = (): Record<string, never> => ({});
export type App = AppDatabase<Record<string, never>>;
export type System = SystemDatabase<Record<string, never>>;
export const appDatabase = (): App => createAppDatabase(options('dozor_app', 'dev-only-app', 'worker-it'), noModels);
export const systemDatabase = (): System =>
  createSystemDatabase(options('dozor_system', 'dev-only-system', 'worker-it-system'), noModels);

export const redis = (): Redis => new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
export const redisPrefix = (): string => `it:${SLOT}:${randomUUID()}:`;

export function broker(name = 'worker-it'): Broker {
  return new Broker({
    url: AMQP_URL,
    logger: silentLogger,
    connectionName: name,
    backoff: { initialMs: 50, maxMs: 500, factor: 2 },
  });
}

/** Opens and closes a plain connection for inspection. */
export async function withAmqp<T>(fn: (model: ChannelModel) => Promise<T>): Promise<T> {
  const model = await connect(AMQP_URL);
  // A channel error without a listener is re-emitted on the connection and would end the test thread.
  model.on('error', () => undefined);
  try {
    return await fn(model);
  } finally {
    await model.close().catch(() => undefined);
  }
}

export async function purgeQueues(): Promise<void> {
  await withAmqp(async (model) => {
    const channel = await model.createChannel();
    await assertTopology(channel);
    for (const queue of [...CLOUD_REGIONS.map(runQueue), ...RETRY_QUEUES, DEAD_QUEUE]) {
      await channel.purgeQueue(queue).catch(() => undefined);
    }
    await channel.close();
  });
}

/** Takes every message of the run queues (acknowledged, so they are gone) and returns the jobs. */
export async function drainJobs(): Promise<RunJob[]> {
  return withAmqp(async (model) => {
    const channel = await model.createChannel();
    const jobs: RunJob[] = [];
    for (const location of CLOUD_REGIONS) {
      for (;;) {
        const message = await channel.get(runQueue(location), { noAck: true });
        if (message === false) break;
        const job = decodeJob(message.content);
        if (job === null) throw new Error('an invalid job in a run queue');
        jobs.push(job);
      }
    }
    await channel.close();
    return jobs;
  });
}

/** Removes the checks of every company in the slot (their due rows go with them): the scheduler of a test sees only its own checks. */
export async function removeAllChecks(app: App, system: System): Promise<void> {
  const owners = await system.system(async ({ query }) => query('SELECT DISTINCT org_id FROM checks'));
  for (const row of owners) {
    const orgId = String(row['org_id']);
    await app.tenant(orgId, async ({ query }) => {
      await query('DELETE FROM checks WHERE org_id = $1', [orgId]);
    });
  }
}

export interface Company {
  readonly orgId: string;
  readonly envId: string;
  readonly disabledEnvId: string;
  readonly serviceId: string;
  readonly checkIds: readonly string[];
}

/** A company with one enabled and one disabled environment, one http service and `checks` checks run from `runFrom`. */
export async function createCompany(
  app: App,
  checks: number,
  runFrom: readonly string[] = ['fra', 'hel'],
  checkIds: readonly string[] = Array.from({ length: checks }, () => uuidv7()),
): Promise<Company> {
  const c: Company = {
    orgId: uuidv7(),
    envId: uuidv7(),
    disabledEnvId: uuidv7(),
    serviceId: uuidv7(),
    checkIds,
  };
  await app.tenant(c.orgId, async ({ query }) => {
    const slug = `it-${randomUUID().slice(0, 8)}`;
    await query('INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, $2, $3, $4, $5)', [
      c.orgId,
      'Worker IT',
      slug,
      'eu',
      'Europe/Berlin',
    ]);
    await query(
      'INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, true), ($1, $5, $6, $7, false)',
      [c.orgId, c.envId, 'Production', 'production', c.disabledEnvId, 'Staging', 'staging'],
    );
    await query('INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [
      c.orgId,
      c.serviceId,
      'gateway',
      'http',
    ]);
    await query(
      'INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true), ($1, $2, $5, $6, false)',
      [c.orgId, c.serviceId, c.envId, 'https://gateway.example.com', c.disabledEnvId, 'https://stage.example.com'],
    );
    for (const checkId of c.checkIds) {
      await query(
        'INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [c.orgId, checkId, c.serviceId, 'http', JSON.stringify({ method: 'GET', path: '/health' }), 30, 2_000, runFrom],
      );
    }
  });
  return c;
}

export interface ResultRow {
  readonly checkId: string;
  readonly envId: string;
  readonly location: string;
  readonly roundAt: number;
  readonly outcome: string;
}

export async function resultsOf(app: App, orgId: string): Promise<ResultRow[]> {
  return app.tenant(orgId, async ({ query }) =>
    (
      await query(
        'SELECT check_id, env_id, location, round_at, outcome FROM check_results_of_org ORDER BY round_at, check_id, location',
      )
    ).map((row) => ({
      checkId: String(row['check_id']),
      envId: String(row['env_id']),
      location: String(row['location']),
      roundAt: (row['round_at'] as Date).getTime(),
      outcome: String(row['outcome']),
    })),
  );
}

export async function dueOf(app: App, orgId: string): Promise<Map<string, number>> {
  return app.tenant(orgId, async ({ query }) => {
    const rows = await query('SELECT check_id, due_at FROM check_due');
    return new Map(rows.map((row) => [String(row['check_id']), (row['due_at'] as Date).getTime()]));
  });
}

export async function waitFor(condition: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A clock the test moves. */
export function testClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let at = start;
  return { now: () => at, advance: (ms) => (at += ms) };
}
