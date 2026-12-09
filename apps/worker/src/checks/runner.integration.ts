// The runner against the slot database: what the loader reads and decrypts in the scope of the company, and a worker started with
// WORKER_LOCATIONS and the runner of checkRunner() that schedules, runs (in a check thread) and writes a result.
// `DOZOR_IT_SLOT=t171 pnpm --filter @dozor/worker test:integration`.
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { checkRunner } from '../runner/index.ts';
import { runKey } from '../schedule/slots.ts';
import { startWorker } from '../worker.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  type Company,
  createCompany,
  DATABASE,
  purgeQueues,
  REDIS_URL,
  redisPrefix,
  removeAllChecks,
  resultsOf,
  type System,
  systemDatabase,
  testClock,
  waitFor,
} from '../integration/support.ts';
import { CheckLoader } from './load.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
const keyring = parseKeyring(KEY);
const OTHER = parseKeyring(`k9:active:${randomBytes(32).toString('base64')}`);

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

const HTTP_CONFIG = {
  method: 'GET',
  path: '/health',
  headers: [
    { k: 'Authorization', secret: 'api-token', prefix: 'Bearer ' },
    { k: 'X-Env', v: 'prod' },
  ],
  expect: { status: 200 },
};

async function addCheck(c: Company, kind: string, config: unknown, runFrom: readonly string[] = ['fra']): Promise<string> {
  const id = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      'INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, $4, $5, 30, 2000, $6)',
      [c.orgId, id, c.serviceId, kind, JSON.stringify(config), runFrom],
    );
  });
  return id;
}

async function addSecret(c: Company, name: string, values: readonly { envId: string | null; value: string; ring?: typeof keyring }[]): Promise<string> {
  const id = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO secrets (org_id, id, name, type) VALUES ($1, $2, $3, $4)', [c.orgId, id, name, 'token']);
    for (const { envId, value, ring } of values) {
      const valueEnc = encrypt(ring ?? keyring, { purpose: 'secret-value', orgId: c.orgId, secretId: id, environmentId: envId }, new Secret(value));
      await query('INSERT INTO secret_values (org_id, id, secret_id, env_id, value_enc) VALUES ($1, $2, $3, $4, $5)', [c.orgId, uuidv7(), id, envId, valueEnc]);
    }
  });
  return id;
}

const jobOf = (c: Company, checkId: string, kind: RunJob['kind'] = 'http', envId = c.envId): RunJob => ({
  v: 1,
  key: runKey(c.orgId, checkId, envId, 'fra', 1_000_000),
  orgId: c.orgId,
  checkId,
  envId,
  location: 'fra',
  kind,
  slotAt: 1_000_000,
  expiresAt: 1_030_000,
  timeoutMs: 2000,
});

const never = new AbortController().signal;

describe('CheckLoader', () => {
  const loader = (): CheckLoader => new CheckLoader({ db: app, keyring, logger: silentLogger });

  it('reads the check, the address of the environment and the value of its secret for that environment', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addCheck(c, 'http', HTTP_CONFIG);
    await addSecret(c, 'api-token', [
      { envId: null, value: 'default-value' },
      { envId: c.envId, value: 'production-value' },
    ]);
    await addSecret(c, 'unused', [{ envId: null, value: 'never-sent' }]);
    const prepared = await loader().prepare(jobOf(c, checkId), never);
    expect(prepared).toEqual({
      kind: 'task',
      task: { kind: 'http', config: HTTP_CONFIG, baseUrl: 'https://gateway.example.com', secrets: { 'api-token': 'production-value' }, timeoutMs: 2000, intervalS: 30 },
    });
  });

  it('falls back to the common value', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addCheck(c, 'http', HTTP_CONFIG);
    await addSecret(c, 'api-token', [{ envId: null, value: 'default-value' }]);
    const prepared = await loader().prepare(jobOf(c, checkId), never);
    expect(prepared.kind === 'task' && prepared.task.secrets).toEqual({ 'api-token': 'default-value' });
  });

  it('a referenced secret without a value, or one that does not decrypt, is no_data secret_missing', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addCheck(c, 'http', HTTP_CONFIG);
    await expect(loader().prepare(jobOf(c, checkId), never)).resolves.toMatchObject({ kind: 'result', result: { outcome: 'no_data', error: 'secret_missing' } });
    await addSecret(c, 'api-token', [{ envId: c.envId, value: 'v', ring: OTHER }]);
    const prepared = await loader().prepare(jobOf(c, checkId), never);
    expect(prepared).toMatchObject({ kind: 'result', result: { outcome: 'no_data', error: 'secret_missing (reason=unreadable)' } });
  });

  it('a location or an environment taken off the check since the job was published is not run', async () => {
    const c = await createCompany(app, 0);
    const tcp = await addCheck(c, 'tcp', { host: 'example.com', port: 443 });
    await expect(loader().prepare({ ...jobOf(c, tcp, 'tcp'), location: 'hel' }, never)).resolves.toMatchObject({ result: { error: 'check_not_runnable (reason=location)' } });
    await app.tenant(c.orgId, async ({ query }) => {
      await query('UPDATE checks SET env_ids = $2 WHERE id = $1', [tcp, [c.envId]]);
    });
    await expect(loader().prepare(jobOf(c, tcp, 'tcp', c.disabledEnvId), never)).resolves.toMatchObject({
      result: { error: 'check_not_runnable (reason=environment_removed)' },
    });
  });

  it('refuses to send a credential in clear text (Q-86 interim) before decrypting anything', async () => {
    const c = await createCompany(app, 0);
    const redis = await addCheck(c, 'redis', { host: 'cache.example.com', port: 6379, tls: false, password: { secret: 'cache' } });
    await addSecret(c, 'cache', [{ envId: null, value: 'pw' }]);
    await expect(loader().prepare(jobOf(c, redis, 'redis'), never)).resolves.toMatchObject({
      kind: 'result',
      result: { outcome: 'no_data', error: 'cleartext_credentials (field=password)', payload: { subject: 'configuration' } },
    });
  });

  it('an invalid config, a disabled environment and a deleted check are decided without running', async () => {
    const c = await createCompany(app, 0);
    const broken = await addCheck(c, 'http', { method: 'GET', path: '/health' });
    await expect(loader().prepare(jobOf(c, broken), never)).resolves.toMatchObject({ result: { error: 'config_invalid' } });
    const tcp = await addCheck(c, 'tcp', { host: 'example.com', port: 443 });
    await expect(loader().prepare(jobOf(c, tcp, 'tcp', c.disabledEnvId), never)).resolves.toMatchObject({
      result: { error: 'check_not_runnable (reason=environment_disabled)' },
    });
    await expect(loader().prepare(jobOf(c, uuidv7(), 'tcp'), never)).resolves.toMatchObject({ result: { error: 'check_not_runnable (reason=deleted)' } });
  });

  it('T-238: a job published before its environment was archived is not run, and runs again after a restore', async () => {
    const c = await createCompany(app, 0);
    const tcp = await addCheck(c, 'tcp', { host: 'example.com', port: 443 });
    const setArchived = (archived: boolean) =>
      app.tenant(c.orgId, async ({ query }) => query(`UPDATE environments SET archived_at = ${archived ? 'now()' : 'NULL'} WHERE id = $1`, [c.envId]));
    await setArchived(true);
    await expect(loader().prepare(jobOf(c, tcp, 'tcp'), never)).resolves.toMatchObject({
      kind: 'result',
      result: { outcome: 'no_data', error: 'check_not_runnable (reason=environment)' },
    });
    await setArchived(false);
    await expect(loader().prepare(jobOf(c, tcp, 'tcp'), never)).resolves.toMatchObject({ kind: 'task' });
  });
});

describe('a worker with WORKER_LOCATIONS and the isolated runner', () => {
  beforeEach(async () => {
    await purgeQueues();
  });

  it('starts, schedules a check, runs it in a check thread and writes its result', async () => {
    const env = {
      DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
      DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
      AMQP_URL,
      REDIS_URL,
      WORKER_LOCATIONS: 'fra',
      WORKER_PREFETCH: '2',
      WORKER_NOTIFIER: 'off',
      ENCRYPTION_KEY: KEY,
    };
    const runner = checkRunner(env, {
      logger: silentLogger,
      entry: fileURLToPath(new URL('../runner/child.ts', import.meta.url)),
      execArgv: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types'],
    });
    expect(runner).not.toBeNull();
    const c = await createCompany(app, 0);
    // a private address: the cloud refuses it, which proves the thread applied the cloud policy
    const checkId = await addCheck(c, 'tcp', { host: '127.0.0.1', port: 5432 });
    const clock = testClock(Date.now());
    const worker = await startWorker(loadConfig(env), { logger: silentLogger, runner, redisPrefix: redisPrefix(), now: clock.now, tickMs: 100 });
    try {
      await waitFor(async () => (await app.tenant(c.orgId, async ({ query }) => query('SELECT 1 FROM check_due'))).length > 0, 20_000, 'the due row');
      clock.advance(31_000);
      await waitFor(async () => (await resultsOf(app, c.orgId)).length > 0, 30_000, 'the result');
      const rows = await app.tenant(c.orgId, async ({ query }) => query('SELECT check_id, location, outcome, error, payload FROM check_results_of_org'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ check_id: checkId, location: 'fra', outcome: 'no_data', payload: { code: 'address_forbidden', subject: 'policy' } });
    } finally {
      await worker.close(2_000);
      await runner?.close?.();
    }
  });
});
