// Support of the database tests. Only the dev stand and only slot databases can ever be reached from here.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import pg from 'pg';
import type { Sequelize } from 'sequelize';
import { type CoreModels, defineCoreModels } from '../../models/core/index.ts';
import { Lease } from '../lease.ts';
import { AREAS, migrationFiles as migrationFileList, PACKAGE } from './areas.ts';

const migrationFileCount = (): number => migrationFileList().length;
import {
  type AppDatabase,
  createAppDatabase,
  createOperatorDatabase,
  createSystemDatabase,
  type DatabaseOptions,
  type OperatorDatabase,
  type SystemDatabase,
  uuidv7,
} from '../index.ts';

export { migrationFiles, PACKAGE } from './areas.ts';
const HOST = '127.0.0.1';
const PORT = 54329;
/** Development passwords of infra/dev/README.md: they exist on the local stand only. */
const PASSWORDS = {
  dozor_owner: 'dev-only-owner',
  dozor_app: 'dev-only-app',
  dozor_system: 'dev-only-system',
  dozor_operator: 'dev-only-operator',
} as const;
export type Role = keyof typeof PASSWORDS;

function slots(): readonly string[] {
  const names = (process.env.DOZOR_IT_DATABASES ?? 'dozor_t022,dozor_t022b').split(',');
  if (names.length !== 2 || names[0] === names[1] || !names.every((n) => /^dozor_t\d{1,4}[a-z]?$/.test(n))) {
    throw new Error('DOZOR_IT_DATABASES must name two different slot databases such as dozor_t022,dozor_t022b');
  }
  return names;
}
export const DATABASES = slots();
export const MAIN = DATABASES[0] ?? '';

/** Time limit of one call of sequelize-cli. */
export const CLI_TIMEOUT_MS = 300_000;
const MIN_FREE_BYTES = 20 * 1024 ** 3;
/** Temporary files a whole run may make the server write, per slot. The tests write next to nothing. */
export const TEMP_BYTES_LIMIT = 1024 ** 3;

/**
 * Less than 20 GB free where this run or the dev stand writes: the temporary directory, the package, and the directories in
 * DOZOR_IT_DISKS (separated by ";"), for example the drive of the data of Docker.
 */
export function diskProblem(): string | null {
  const dirs = new Set([tmpdir(), PACKAGE, ...(process.env.DOZOR_IT_DISKS ?? '').split(';').filter((dir) => dir !== '')]);
  for (const dir of dirs) {
    const stats = statfsSync(dir);
    const free = stats.bavail * stats.bsize;
    if (free < MIN_FREE_BYTES) return `${dir} has ${Math.floor(free / 1024 ** 3)} GB free, at least 20 are needed`;
  }
  return null;
}

/** Bytes of temporary files the server has written for this database since its statistics began. */
export async function tempBytes(database: string): Promise<number> {
  return withClient(
    'dozor_owner',
    async (client) => {
      const { rows } = await client.query<{ bytes: string }>('SELECT temp_bytes::text AS bytes FROM pg_stat_database WHERE datname = current_database()');
      return Number(rows[0]?.bytes ?? Number.NaN);
    },
    database,
  );
}

export const params = (role: Role, database: string) => ({ host: HOST, port: PORT, user: role, password: PASSWORDS[role], database });

export async function connect(role: Role, database: string = MAIN): Promise<pg.Client> {
  const client = new pg.Client({ ...params(role, database), ssl: false, connectionTimeoutMillis: 15_000, statement_timeout: 60_000, query_timeout: 70_000 });
  // A connection that dies in a test is reported by the query that needs it.
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

export async function withClient<T>(role: Role, fn: (client: pg.Client) => Promise<T>, database: string = MAIN): Promise<T> {
  const client = await connect(role, database);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export const options = (role: Role, change: Partial<DatabaseOptions> = {}, database: string = MAIN): DatabaseOptions => ({
  ...params(role, database),
  tls: false,
  poolMax: 5,
  acquireTimeoutMs: 15_000,
  connectTimeoutMs: 15_000,
  scopeTimeoutMs: 30_000,
  applicationName: 'dozor-integration',
  ...change,
});
/** The models of every area on one instance; typed access is only to those of core. */
export function defineAll(sequelize: Sequelize): CoreModels {
  const models = defineCoreModels(sequelize);
  for (const { name, area } of AREAS) if (name !== 'core') area.defineModels(sequelize);
  return models;
}
export type App = AppDatabase<CoreModels>;
export type System = SystemDatabase<CoreModels>;
export const appDatabase = (change: Partial<DatabaseOptions> = {}, database?: string): App =>
  createAppDatabase(options('dozor_app', change, database), defineAll);
export const systemDatabase = (change: Partial<DatabaseOptions> = {}): System =>
  createSystemDatabase(options('dozor_system', change), defineAll);
export type Operator = OperatorDatabase<CoreModels>;
/** The client of the admin API (dozor_operator, T-197). */
export const operatorDatabase = (change: Partial<DatabaseOptions> = {}, database?: string): Operator =>
  createOperatorDatabase(options('dozor_operator', change, database), defineAll);

/** sequelize-cli exactly as the db:* scripts run it, without any PG* variable and with a complete literal URL. */
export function cli(
  database: string,
  command: string,
  change: { env?: Record<string, string>; role?: Role } = {},
): { status: number | null; output: string } {
  const role = change.role ?? 'dozor_owner';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|DATABASE_)/.test(key)));
  const url = `postgresql://${role}:${PASSWORDS[role]}@${HOST}:${PORT}/${database}`;
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '../../vitest.workspace.ts', 'sequelize', command],
    { cwd: PACKAGE, encoding: 'utf8', env: { ...env, DATABASE_MIGRATION_URL: url, ...change.env }, timeout: CLI_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  const timedOut = result.error !== undefined ? `\n${result.error.name}: timed out or did not start` : '';
  return { status: result.status, output: `${result.stdout}${result.stderr}${timedOut}` };
}

/** The scripts take one step back at a time: back until nothing is applied, as often as there are migrations at most. */
export function undoAll(database: string): void {
  for (let step = 0; step <= migrationFileCount() + 1; step += 1) {
    if (!/^up /m.test(cliOk(database, 'db:migrate:status'))) return;
    cliOk(database, 'db:migrate:undo');
  }
  throw new Error(`migrations of ${database} could not all be taken back`);
}

export function cliOk(database: string, command: string, env: Record<string, string> = {}): string {
  const { status, output } = cli(database, command, { env });
  if (status !== 0) throw new Error(`sequelize-cli ${command} on ${database} failed:\n${output}`);
  return output;
}

/** Settings of one context for a plain client, inside a transaction that is always rolled back. */
export async function asContext<T>(client: pg.Client, settings: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    for (const [name, value] of Object.entries(settings)) await client.query('SELECT set_config($1, $2, true)', [name, value]);
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

/** The SQLSTATE of the error the work fails with; null when it does not fail. */
export async function stateOf(work: () => Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (error) {
    const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
    return typeof code === 'string' ? code : 'no-code';
  }
}

const leases = new WeakMap<object, Lease>();
// `batch` is the first statement of every scope (BEGIN with the context), `internal` the one of the tests.
for (const method of ['internal', 'batch'] as const) {
  const original: unknown = Reflect.get(Lease.prototype, method);
  Object.defineProperty(Lease.prototype, method, {
    configurable: true,
    writable: true,
    value: function (this: Lease, ...args: unknown[]): unknown {
      leases.set(this.handle, this);
      return Reflect.apply(original as () => unknown, this, args);
    },
  });
}
/** The lease behind a scope: product code cannot get it, the tests use it to break the rules. */
export function leaseOf(scope: { transaction: object }): Lease {
  const lease = leases.get(Reflect.get(scope.transaction, 'connection') as object);
  if (lease === undefined) throw new Error('no lease');
  return lease;
}
/** A statement past the filter, on the connection of the scope. */
export async function raw(scope: { transaction: object }, sql: string, values: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
  return (await leaseOf(scope).internal(sql, values)).rows;
}

/** The error the work fails with. */
export async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

export const hash = (text: string): Buffer => createHash('sha256').update(text).digest();
export const randomHash = (): Buffer => randomBytes(32);
/** The frame of an envelope; the content is random, nothing can decrypt it. */
export const envelope = (): Buffer => Buffer.concat([Buffer.from([1, 2]), Buffer.from('k1'), randomBytes(12 + 20 + 16)]);
export const inAnHour = (): Date => new Date(Date.now() + 3_600_000);
const label = (): string => randomBytes(6).toString('hex');

export interface Account {
  userId: string;
  email: string;
  sessionHash: Buffer;
  refreshHash: Buffer;
  resetHash: Buffer;
  pairingHash: Buffer;
  subject: string;
}

/** A user with one row in every account table. */
export async function createAccount(db: App): Promise<Account> {
  const userId = uuidv7();
  const account: Account = {
    userId,
    email: `${label()}@example.invalid`,
    sessionHash: randomHash(),
    refreshHash: randomHash(),
    resetHash: randomHash(),
    pairingHash: randomHash(),
    subject: label(),
  };
  const expiresAt = inAnHour();
  await db.user(userId, async ({ models: m, transaction }) => {
    await m.User.create({ id: userId, email: account.email, locale: 'ru', timezone: 'Europe/Moscow', name: 'Demo' }, { transaction });
    await m.UserCredential.create(
      { userId, passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', totpSecretEnc: envelope(), totpEnabledAt: new Date() },
      { transaction },
    );
    await m.UserIdentity.create({ userId, provider: 'github', subject: account.subject }, { transaction });
    const session = await m.Session.create(
      { userId, tokenHash: account.sessionHash, tokenExpiresAt: expiresAt, expiresAt, client: 'web', ip: '192.0.2.1' },
      { transaction },
    );
    await m.RefreshToken.create({ userId, sessionId: session.id, tokenHash: account.refreshHash, expiresAt }, { transaction });
    await m.EmailCode.create(
      { userId, purpose: 'verify-email', email: account.email, codeMac: `v1.k1.${'A'.repeat(43)}`, expiresAt },
      { transaction },
    );
    await m.PasswordResetToken.create({ userId, tokenHash: account.resetHash, expiresAt }, { transaction });
    await m.BackupCode.create({ userId, codeHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA' }, { transaction });
    await m.PairingCode.create({ userId, tokenHash: account.pairingHash, expiresAt }, { transaction });
    await m.AccountAuditLog.create({ userId, action: 'auth.login', objectType: 'session', source: 'web' }, { transaction });
    await m.AccountIdempotencyKey.create(
      { userId, keyHash: randomHash(), endpoint: 'orgs.create', requestHash: randomHash(), expiresAt },
      { transaction },
    );
  });
  for (const { area } of AREAS) if (area.fixture !== undefined) await db.user(userId, ({ query }) => area.fixture?.account(query, userId) ?? Promise.resolve());
  return account;
}

export interface Company {
  orgId: string;
  slug: string;
  owner: Account;
  envId: string;
  otherEnvId: string;
  serviceId: string;
  otherServiceId: string;
  checkId: string;
  heartbeatId: string;
  heartbeatHash: Buffer;
  secretId: string;
  agentId: string;
  agentHash: Buffer;
  inviteHash: Buffer;
  apiTokenHash: Buffer;
}

/** A company with at least one row in every tenant table. */
export async function createCompany(db: App, owner?: Account): Promise<Company> {
  const person = owner ?? (await createAccount(db));
  const c: Company = {
    orgId: uuidv7(),
    slug: `demo-${label()}`,
    owner: person,
    envId: uuidv7(),
    otherEnvId: uuidv7(),
    serviceId: uuidv7(),
    otherServiceId: uuidv7(),
    checkId: uuidv7(),
    heartbeatId: uuidv7(),
    heartbeatHash: randomHash(),
    secretId: uuidv7(),
    agentId: uuidv7(),
    agentHash: randomHash(),
    inviteHash: randomHash(),
    apiTokenHash: randomHash(),
  };
  const { orgId } = c;
  await db.tenant(orgId, { userId: person.userId }, async ({ models: m, transaction }) => {
    const t = { transaction };
    await m.Org.create({ id: orgId, name: 'Demo', slug: c.slug, region: 'eu', timezone: 'Europe/Berlin' }, t);
    await m.OrgSettings.create({ orgId }, t);
    await m.Environment.create({ orgId, id: c.envId, name: 'Production', key: 'production', oncallEnabled: true }, t);
    await m.Environment.create({ orgId, id: c.otherEnvId, name: 'Staging', key: 'staging', oncallEnabled: false, copiedFrom: c.envId }, t);
    await m.Membership.create({ orgId, userId: person.userId, role: 'owner', scopeKind: 'all', envScope: [] }, t);
    await m.Invite.create(
      {
        orgId,
        email: 'guest@example.invalid',
        role: 'engineer',
        scopeKind: 'list',
        envScope: [c.otherEnvId],
        invitedBy: person.userId,
        tokenHash: c.inviteHash,
        expiresAt: inAnHour(),
      },
      t,
    );
    await m.ApiToken.create(
      {
        orgId,
        name: 'CI',
        tokenHash: c.apiTokenHash,
        mask: 'dz_ci_****1a2b',
        scopes: ['deploys:write'],
        scopeKind: 'list',
        envScope: [c.envId],
        createdBy: person.userId,
      },
      t,
    );
    await m.Agent.create({ orgId, id: c.agentId, name: 'agent-1', tokenHash: c.agentHash, envIds: [c.envId] }, t);
    await m.AuditLog.create({ orgId, actorType: 'user', actorId: person.userId, action: 'org.create', objectType: 'org', source: 'web' }, t);
    await m.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'dozor-verify-0123456789' }, t);
    await m.Service.create({ orgId, id: c.serviceId, name: 'gateway', type: 'http' }, t);
    await m.Service.create({ orgId, id: c.otherServiceId, name: 'database', type: 'postgres' }, t);
    await m.ServiceEnv.create({ orgId, serviceId: c.serviceId, envId: c.envId, baseUrl: 'https://gateway.example.com' }, t);
    await m.ServiceEnv.create({ orgId, serviceId: c.serviceId, envId: c.otherEnvId, baseUrl: 'https://stage.example.com', enabled: false }, t);
    await m.ServiceDep.create({ orgId, serviceId: c.serviceId, dependsOnId: c.otherServiceId, source: 'manual', confirmedAt: new Date() }, t);
    await m.Check.create(
      { orgId, id: c.checkId, serviceId: c.serviceId, kind: 'http', config: { path: '/health' }, runFrom: ['fra', 'hel'], envIds: [c.envId] },
      t,
    );
    await m.Check.create(
      {
        orgId,
        id: c.heartbeatId,
        serviceId: c.serviceId,
        kind: 'heartbeat',
        config: { cron: '0 2 * * *', tz: 'UTC' },
        runFrom: [],
        heartbeatTokenHash: c.heartbeatHash,
        heartbeatTokenEnc: envelope(),
      },
      t,
    );
    await m.Secret.create({ orgId, id: c.secretId, name: 'db-password', type: 'password', usedBy: [c.checkId] }, t);
    await m.SecretValue.create({ orgId, secretId: c.secretId, envId: null, valueEnc: envelope() }, t);
    await m.IdempotencyKey.create(
      { orgId, actorType: 'user', actorId: person.userId, keyHash: randomHash(), endpoint: 'services.create', requestHash: randomHash(), expiresAt: inAnHour() },
      t,
    );
  });
  const ids = { orgId, userId: person.userId, envId: c.envId, serviceId: c.serviceId, checkId: c.checkId, agentId: c.agentId };
  for (const { area } of AREAS) if (area.fixture !== undefined) await db.tenant(orgId, ({ query }) => area.fixture?.company(query, ids) ?? Promise.resolve());
  return c;
}
