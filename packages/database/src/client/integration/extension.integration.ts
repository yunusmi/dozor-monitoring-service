// Proof that another task can add an area (tables, a sequence, a view, a hypertable with an aggregate, grants in other schemas, models, closed
// lists, a three-column foreign key, rows for the isolation tests) with files of its own only. A copy of the package in the temporary
// directory gets a throwaway area and a migration 9000 (a number no area uses), and the unchanged tests of this package run there against
// the slot databases.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dumpCatalog } from '../catalog.ts';
import { cliOk, DATABASES, diskProblem, MAIN, PACKAGE, undoAll, withClient } from './support.ts';

const ROOT = path.resolve(PACKAGE, '..', '..');
/** The throwaway migration: a number no real area uses, so that it is recorded alone. */
const EXTRA_MIGRATION = '9000-01-extra.cjs';
let copy = '';
let database = '';

const MIGRATION = `'use strict';
const { NOW, TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');
module.exports = migration(__filename, {
  up: [
    \`CREATE TABLE public.extra_orders (
       org_id uuid NOT NULL,
       id bigserial NOT NULL,
       service_id uuid NOT NULL,
       env_id uuid NOT NULL,
       state text NOT NULL DEFAULT 'new' CONSTRAINT extra_orders_state_check CHECK (state IN ('new', 'done')),
       push_token text NOT NULL,
       created_at \${NOW},
       done_at \${TIME},
       CONSTRAINT extra_orders_pkey PRIMARY KEY (org_id, id),
       CONSTRAINT extra_orders_service_env_fkey FOREIGN KEY (org_id, service_id, env_id)
         REFERENCES public.service_envs (org_id, service_id, env_id) ON DELETE CASCADE
     );
     CREATE INDEX extra_orders_service_env_idx ON public.extra_orders (org_id, service_id, env_id);
     CREATE UNIQUE INDEX extra_orders_push_token_key ON public.extra_orders (push_token);
     \${rls('extra_orders')}
     \${tenantPolicy('extra_orders')}
     GRANT SELECT, INSERT (org_id, service_id, env_id, push_token), UPDATE (state, done_at), DELETE ON public.extra_orders TO dozor_app;
     GRANT USAGE ON SEQUENCE public.extra_orders_id_seq TO dozor_app;
     GRANT SELECT (org_id, id, state) ON public.extra_orders TO dozor_system;\`,

    \`CREATE TABLE public.extra_results (time \${TIME} NOT NULL, org_id uuid NOT NULL, check_id uuid NOT NULL, ok boolean NOT NULL);
     SELECT create_hypertable('public.extra_results', 'time');
     GRANT SELECT, INSERT ON public.extra_results TO dozor_system;
     INSERT INTO public.extra_results VALUES ('2026-01-01Z', gen_random_uuid(), gen_random_uuid(), true);
     CREATE MATERIALIZED VIEW public.extra_results_1h WITH (timescaledb.continuous) AS
       SELECT time_bucket('1 hour', time) AS bucket, org_id, count(*) AS total FROM public.extra_results GROUP BY 1, 2 WITH NO DATA;
     CREATE VIEW public.extra_results_of_org WITH (security_barrier) AS
       SELECT time, org_id, check_id, ok FROM public.extra_results
        WHERE org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid) WITH CASCADED CHECK OPTION;
     GRANT SELECT, INSERT ON public.extra_results_of_org TO dozor_app;\`,
  ],
  down: [
    'DROP VIEW public.extra_results_of_org',
    'DROP MATERIALIZED VIEW public.extra_results_1h',
    'DROP TABLE public.extra_results',
    'DROP TABLE public.extra_orders',
  ],
});
`;

const AREA = `import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import type { Area } from '../../client/area.ts';
import { migrations, recorded } from './recorded.ts';

function defineExtraModels(sequelize: Sequelize) {
  class ExtraOrder extends Model<InferAttributes<ExtraOrder>, InferCreationAttributes<ExtraOrder>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare serviceId: string;
    declare envId: string;
    declare state: CreationOptional<'new' | 'done'>;
    declare pushToken: string;
    declare createdAt: CreationOptional<Date>;
    declare doneAt: CreationOptional<Date | null>;
  }
  ExtraOrder.init(
    {
      orgId: { type: DataTypes.UUID, field: 'org_id', allowNull: false },
      id: { type: DataTypes.BIGINT, field: 'id', allowNull: false, primaryKey: true, autoIncrement: true },
      serviceId: { type: DataTypes.UUID, field: 'service_id', allowNull: false },
      envId: { type: DataTypes.UUID, field: 'env_id', allowNull: false },
      state: { type: DataTypes.TEXT, field: 'state', allowNull: false, defaultValue: 'new' },
      pushToken: { type: DataTypes.TEXT, field: 'push_token', allowNull: false },
      createdAt: { type: DataTypes.DATE, field: 'created_at' },
      doneAt: { type: DataTypes.DATE, field: 'done_at', allowNull: true },
    },
    { sequelize, tableName: 'extra_orders' },
  );
  class ExtraResult extends Model<InferAttributes<ExtraResult>, InferCreationAttributes<ExtraResult>> {
    declare time: Date;
    declare orgId: string;
    declare checkId: string;
    declare ok: boolean;
  }
  ExtraResult.init(
    {
      time: { type: DataTypes.DATE, field: 'time', allowNull: false, primaryKey: true },
      orgId: { type: DataTypes.UUID, field: 'org_id', allowNull: false },
      checkId: { type: DataTypes.UUID, field: 'check_id', allowNull: false },
      ok: { type: DataTypes.BOOLEAN, field: 'ok', allowNull: false },
    },
    { sequelize, tableName: 'extra_results' },
  );
  return { ExtraOrder, ExtraResult };
}

export const area: Area = {
  access: {
    tables: {
      extra_orders: {
        policies: { tenant: { command: 'ALL', settings: ['app.org_id'] } },
        app: { select: 'all', insert: ['org_id', 'service_id', 'env_id', 'push_token'], update: ['state', 'done_at'], delete: true },
        system: { select: ['org_id', 'id', 'state'] },
      },
      extra_results: { policies: {}, app: {}, system: { select: 'all', insert: 'all' } },
    },
    withoutRls: { extra_results: 'a hypertable (Q-49): the app reads and writes only the view' },
    views: {
      extra_results_of_org: { app: { select: 'all', insert: 'all' }, system: {} },
      extra_results_1h: { app: {}, system: {} },
    },
    sequences: { extra_orders_id_seq: { app: ['USAGE'], system: [] } },
    notSecret: { 'extra_orders.push_token': 'an address of a device, useless without the keys of the push service' },
    globalUnique: { extra_orders_push_token_key: 'a device is known once' },
    functions: [],
    otherSchemas: ['_timescaledb_internal'],
    otherGrants: ['_timescaledb_internal._hyper_N_N_chunk SELECT dozor_system', '_timescaledb_internal._hyper_N_N_chunk INSERT dozor_system'],
  },
  recorded,
  migrations,
  columnValues: { 'extra_orders.state': ['new', 'done'] },
  filledByDatabase: ['created_at'],
  defineModels: (sequelize: Sequelize) => {
    const own = Object.keys(defineExtraModels(sequelize));
    return Object.fromEntries(Object.entries(sequelize.models).filter(([name]) => own.includes(name)));
  },
  fixture: {
    company: async (query, ids) => {
      const { orgId, serviceId, envId, checkId } = ids;
      await query('INSERT INTO extra_orders (org_id, service_id, env_id, push_token) VALUES ($1, $2, $3, $4)', [orgId, serviceId, envId, 'device-' + orgId]);
      await query('INSERT INTO extra_results_of_org (time, org_id, check_id, ok) VALUES (now(), $1, $2, true)', [orgId, checkId]);
    },
    account: () => Promise.resolve(),
  },
};
`;
const recordedFile = (recorded: unknown, migrations: unknown): string =>
  `import type { Recorded } from '../../client/area.ts';\nexport const recorded: Recorded = ${JSON.stringify(recorded)};\nexport const migrations: Readonly<Record<string, string>> = ${JSON.stringify(migrations)};\n`;

/**
 * Time limit of nested runs: DOZOR_IT_NESTED_TIMEOUT_MS (a positive integer, ms) replaces the defaults. Raise it on a loaded or slow
 * machine, where the nested suites do not fit the defaults; anything but a positive integer means the default.
 */
const nestedTimeout = (fallback: number): number => {
  const raw = process.env.DOZOR_IT_NESTED_TIMEOUT_MS;
  const value = raw !== undefined && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(value) ? value : fallback;
};
/** Every child run has a time limit and starts only when there is room. */
function run(args: string[], env: Record<string, string> = {}, timeoutMs = nestedTimeout(600_000)): { status: number | null; output: string } {
  const disk = diskProblem();
  if (disk !== null) return { status: null, output: `not started: ${disk}` };
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|TEST$|DATABASE_|MODE$|PROD$|DEV$)/.test(key)));
  const result = spawnSync(process.execPath, args, {
    cwd: database,
    encoding: 'utf8',
    env: { ...clean, ...env },
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  const timedOut = result.error !== undefined ? `\n${result.error.name}: timed out after ${timeoutMs} ms or did not start` : '';
  return { status: result.status, output: `${result.stdout}${result.stderr}${timedOut}` };
}
const VITEST = 'node_modules/vitest/vitest.mjs';
/**
 * The migration tests alone take about 20 minutes with the migrations of T-023 on a busy machine; a child killed in the middle of
 * sequelize-cli leaves a migration applied but not listed in the slot. So the limit of a child run is generous, and that of the test above it.
 */
const INTEGRATION_TIMEOUT_MS = nestedTimeout(2_400_000);
/** Test files of the package by name, as exact paths: a bare name such as "models" would also select src/models/<area>/*.integration.ts. */
const integration = (...names: string[]) =>
  run(
    [VITEST, 'run', '--config', 'config/vitest.integration.mjs', ...names.map((name) => `src/client/integration/${name}.integration.ts`)],
    { DOZOR_IT_DATABASES: DATABASES.join(','), DOZOR_IT_DISKS: process.env.DOZOR_IT_DISKS ?? '' },
    INTEGRATION_TIMEOUT_MS,
  );
const sequelize = (name: string, command: string) =>
  run(
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '../../vitest.workspace.ts', 'sequelize', command],
    { DATABASE_MIGRATION_URL: `postgresql://dozor_owner:dev-only-owner@127.0.0.1:54329/${name}` },
    300_000,
  );

const links = (): string[] => [path.join(copy, 'node_modules'), path.join(database, 'node_modules')];

beforeAll(() => {
  copy = mkdtempSync(path.join(tmpdir(), 'dozor-database-extension-'));
  database = path.join(copy, 'packages', 'database');
  mkdirSync(database, { recursive: true });
  // The tooling tests of the package (T-020) read the lint configuration of the repository.
  for (const file of ['package.json', 'vitest.workspace.ts', 'tsconfig.base.json', 'eslint.config.mjs']) cpSync(path.join(ROOT, file), path.join(copy, file));
  for (const entry of ['.sequelizerc', 'package.json', 'tsconfig.json', 'config', 'migrations', 'seeders', 'src']) {
    cpSync(path.join(PACKAGE, entry), path.join(database, entry), { recursive: true });
  }
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
  symlinkSync(path.join(PACKAGE, 'node_modules'), path.join(database, 'node_modules'), 'junction');
  mkdirSync(path.join(database, 'src', 'models', 'extra'));
  writeFileSync(path.join(database, 'migrations', EXTRA_MIGRATION), MIGRATION);
  writeFileSync(path.join(database, 'src', 'models', 'extra', 'area.ts'), AREA);
});

/**
 * The teardown is relaxed on purpose, and still cannot end green on a broken slot:
 * - the migration 9000 is known only to the copy, so it is taken back there, with the sequelize-cli of the copy, at most twice and only
 *   while `db:migrate:status` still lists it as up. The result of those undo runs is not asserted: a test above may have stopped before 9000
 *   was applied, or after a half run, and the teardown must still clean up the copy and the slots;
 * - the junctions go first (rmdirSync, never recursive), then the copy, so nothing behind them is ever deleted;
 * - then the package resets each slot with its own migrations (undoAll, then db:migrate, both through cliOk). If 9000 were still applied,
 *   the package could not undo it (the file is not in its migrations), cliOk throws and the run is red: a slot is never left with an
 *   unknown migration silently. Any later run resets the slots again in its global setup.
 */
afterAll(() => {
  // The migration 9000 is known only to the copy, and it is the last one: take it back there, the package does the rest.
  const extraApplied = new RegExp(`^up ${EXTRA_MIGRATION.replace('.', '[.]')}`, 'm');
  for (const name of DATABASES) {
    for (let step = 0; step < 2 && extraApplied.test(sequelize(name, 'db:migrate:status').output); step += 1) sequelize(name, 'db:migrate:undo');
  }
  // The links first, so that nothing behind them can be deleted.
  for (const link of links()) if (existsSync(link)) rmdirSync(link);
  rmSync(copy, { recursive: true, force: true });
  for (const name of DATABASES) {
    undoAll(name);
    cliOk(name, 'db:migrate');
  }
}, 1_200_000);

describe('an area of another task', () => {
  it('is recorded with the tool of the package', { timeout: 900_000 }, () => {
    const migrated = sequelize(MAIN, 'db:migrate');
    expect(migrated.status, migrated.output).toBe(0);
    const recorded = run(['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'config/record.mjs', MAIN, '^extra_']);
    expect(recorded.status, recorded.output).toBe(0);
    const parsed = JSON.parse(recorded.output) as { recorded: { policies: object; views: object }; migrations: Record<string, string> };
    expect(Object.keys(parsed.recorded.policies)).toEqual(['extra_orders.tenant']);
    expect(Object.keys(parsed.recorded.views)).toEqual(['extra_results_1h', 'extra_results_of_org']);
    const own = Object.fromEntries(Object.entries(parsed.migrations).filter(([file]) => file === EXTRA_MIGRATION));
    writeFileSync(path.join(database, 'src', 'models', 'extra', 'recorded.ts'), recordedFile(parsed.recorded, own));
  });

  it('compiles and passes the unit tests of the package, unchanged', { timeout: 300_000 }, () => {
    const types = run(['node_modules/typescript/bin/tsc', '--noEmit']);
    expect(types.status, types.output).toBe(0);
    const unit = run([VITEST, 'run', '--config', '../../vitest.workspace.ts']);
    expect(unit.status, unit.output.slice(-3_000)).toBe(0);
  });

  it('passes the catalog, isolation, model and migration tests of the package, unchanged, up-down-up included', { timeout: INTEGRATION_TIMEOUT_MS + 60_000 }, () => {
    const result = integration('catalog', 'rls', 'models', 'migrations');
    expect(result.status, result.output.slice(-4_000)).toBe(0);
    expect(result.output).toMatch(/Test Files {2}4 passed/);
  });

  it('a chunk more is data, not a change of the schema', async () => {
    const before = await withClient('dozor_owner', dumpCatalog);
    // A row far from all others makes Timescale create a chunk of its own.
    await withClient('dozor_system', (system) =>
      system.query(`INSERT INTO public.extra_results VALUES ('2001-01-01Z', gen_random_uuid(), gen_random_uuid(), true)`),
    );
    const chunks = await withClient('dozor_owner', async (owner) => (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM show_chunks('public.extra_results')`)).rows);
    expect(chunks[0]?.n).toBeGreaterThanOrEqual(2);
    expect(await withClient('dozor_owner', dumpCatalog)).toEqual(before);
  });

  it.each([
    ['an undeclared sequence', /sequences: \{[^\n]*\n/, '', /relation not declared: public\.extra_orders_id_seq/],
    ['a plain token without a reason', /notSecret: \{[^\n]*\n/, '', /extra_orders\.push_token may hold a plain secret/],
    ['an undeclared grant on the chunks', /otherGrants: \[[^\n]*\n/, '', /grant not declared: _timescaledb_internal\._hyper_N_N_chunk/],
    ['an undeclared hypertable without RLS', /withoutRls: \{[^\n]*\n/, 'withoutRls: {},\n', /extra_results has no ENABLE ROW LEVEL SECURITY/],
    ['an undeclared view', /extra_results_of_org: \{[^\n]*\n/, '', /relation not declared: public\.extra_results_of_org/],
  ])('%s of it is red', { timeout: 900_000 }, (_name, from, to, problem) => {
    const file = path.join(database, 'src', 'models', 'extra', 'area.ts');
    expect(AREA).toMatch(from);
    writeFileSync(file, AREA.replace(from, () => to));
    try {
      const result = integration('catalog');
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(problem);
    } finally {
      writeFileSync(file, AREA);
    }
  });

  it('a table nobody makes rows for is red in the isolation tests', { timeout: 900_000 }, () => {
    const file = path.join(database, 'src', 'models', 'extra', 'area.ts');
    writeFileSync(file, AREA.replace(/await query\('INSERT INTO extra_orders[^\n]*\n/, () => '\n').replace('const { orgId, serviceId, envId, checkId } = ids;', () => 'const { orgId, checkId } = ids;'));
    try {
      const result = integration('rls');
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(/tenant table extra_orders/);
    } finally {
      writeFileSync(file, AREA);
    }
  });
});
