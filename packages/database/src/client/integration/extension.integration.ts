// Proof that another task can add an area (tables, a sequence, a view, a hypertable with an aggregate, grants in other schemas, models, closed
// lists, a three-column foreign key, rows for the isolation tests) with files of its own only. A copy of the package in the temporary
// directory gets a throwaway area and a migration 9000 (a number no area uses), and the unchanged tests of this package run there against
// the slot databases.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dumpCatalog } from '../catalog.ts';
import { cliOk, DATABASES, diskProblem, MAIN, migrationFiles, PACKAGE, undoAll, withClient } from './support.ts';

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
/** Output a child may print before it is stopped. */
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Limit of a child run that is no nested vitest of the integration tests, and of one call of sequelize-cli. */
const CHILD_TIMEOUT_MS = nestedTimeout(600_000);
const SEQUELIZE_TIMEOUT_MS = 300_000;
/** What a test or hook needs beyond the limits of its children (starting them, reading the output, killing a tree). */
const MARGIN_MS = 120_000;
/**
 * The whole process tree of a child: a nested vitest runs sequelize-cli in grandchildren, which would outlive a kill of the child alone and
 * go on writing to the slots while the teardown repairs them.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    // detached below: the child leads a process group of its own, the grandchildren are in it
    process.kill(-pid, 'SIGKILL');
  } catch {
    // the group is gone already
  }
}
/**
 * The children that run now, each with the promise of its end. A test that times out does not stop its child (run is asynchronous): afterEach
 * and the start of afterAll kill what is left and wait for it, so no child writes to the slots during the next test or the repair. On POSIX
 * a child is detached (its own process group, for killTree) and so does not get the Ctrl-C of the terminal: the same kill covers it when the
 * run ends normally.
 */
const live = new Map<ChildProcess, Promise<unknown>>();
async function killLive(): Promise<void> {
  const running = [...live];
  for (const [child] of running) killTree(child.pid);
  await Promise.all(running.map(([, ended]) => ended));
}
/** Every child run has a time limit and starts only when there is room; at the limit its whole process tree is killed. */
async function run(args: string[], env: Record<string, string> = {}, timeoutMs = CHILD_TIMEOUT_MS): Promise<{ status: number | null; output: string }> {
  const disk = diskProblem();
  if (disk !== null) return { status: null, output: `not started: ${disk}` };
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|TEST$|DATABASE_|MODE$|PROD$|DEV$)/.test(key)));
  const child = spawn(process.execPath, args, {
    cwd: database,
    env: { ...clean, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const ended = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('error', resolve);
  }).finally(() => live.delete(child));
  live.set(child, ended);
  const out = { stdout: '', stderr: '' };
  let stopped = '';
  const stop = (reason: string): void => {
    if (stopped !== '') return;
    stopped = `\n${reason}: the process tree was killed`;
    killTree(child.pid);
  };
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].setEncoding('utf8').on('data', (chunk: string) => {
      out[stream] += chunk;
      if (out.stdout.length + out.stderr.length > MAX_OUTPUT) stop(`more than ${MAX_OUTPUT} characters of output`);
    });
  }
  const timer = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
  const status = await new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      stopped ||= `\n${error.name}: did not start`;
      resolve(null);
    });
    child.once('close', (code) => resolve(code));
  });
  clearTimeout(timer);
  return { status: stopped === '' ? status : null, output: `${out.stdout}${out.stderr}${stopped}` };
}
const VITEST = 'node_modules/vitest/vitest.mjs';
/**
 * Limit of one nested vitest run (catalog, rls and models; or the round trip of the migrations below). On a quiet machine the longer one, the
 * round trip, takes about 25 minutes with the 44 migrations of T-449, under a parallel full run about twice that. A child killed in the
 * middle leaves the slots in any state, which the teardown repairs (see there). So the limit is generous, and that of the test above it.
 */
const INTEGRATION_TIMEOUT_MS = nestedTimeout(3_600_000);
/** Test files of the package by name, as exact paths: a bare name such as "models" would also select src/models/<area>/*.integration.ts. */
const integration = (names: string[], options: string[] = []) =>
  run(
    [VITEST, 'run', '--config', 'config/vitest.integration.mjs', ...options, ...names.map((name) => `src/client/integration/${name}.integration.ts`)],
    { DOZOR_IT_DATABASES: DATABASES.join(','), DOZOR_IT_DISKS: process.env.DOZOR_IT_DISKS ?? '' },
    INTEGRATION_TIMEOUT_MS,
  );
const sequelize = (name: string, command: string) =>
  run(
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '../../vitest.workspace.ts', 'sequelize', command],
    { DATABASE_MIGRATION_URL: `postgresql://dozor_owner:dev-only-owner@127.0.0.1:54329/${name}` },
    SEQUELIZE_TIMEOUT_MS,
  );
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * The tests of migrations.integration.ts that an area of another task can break, by their full names: the round trip of every slot (up,
 * down, up of all; one step at a time; every migration down and up again, the migration 9000 included; every file applied), the same catalog
 * in both slots, the recorded hashes, and the failure and the failing down of the migration 9000. The rest of that file proves the frame,
 * sequelize-cli and the single migrations of the package, which an extra area does not touch, and it repeats every earlier migration for
 * the failure test of each one (about 2 minutes each): a nested run of the whole file no longer fits any sane limit.
 */
const ROUND_TRIP = [
  ...DATABASES.flatMap((name) =>
    [
      'up, down, up leaves an identical catalog, down leaves nothing',
      'one step back and forward at a time',
      'every migration: down restores the catalog of the step before, up again gives the same catalog',
      'every file is a .cjs migration and is applied',
    ].map((test) => `${name} > ${test}`),
  ),
  'both slots > have the same catalog',
  `what a migration runs > ${EXTRA_MIGRATION} is what was recorded`,
  `a failed migration > ${EXTRA_MIGRATION} failing at its last statement leaves nothing`,
  'a failed migration > a failing down leaves everything',
];
/** Selects ROUND_TRIP and the hashes of all migrations (each a few milliseconds). */
const ROUND_TRIP_PATTERN = [...ROUND_TRIP, 'what a migration runs > '].map(escape).join('|');

/**
 * What is applied is what the frame marked (public.migration_marks, written in the transaction of the migration); SequelizeMeta can say
 * otherwise after a nested run was killed: its step tests apply and take back migrations directly through the frame, and sequelize-cli lists
 * a migration only after its commit. So the list is set to the marks, for the migrations of the copy only, as the README says for "A
 * migration that is applied but not listed"; then sequelize-cli can take everything back. A consistent slot is left as it is.
 */
async function listAsMarked(name: string): Promise<void> {
  const files = [...migrationFiles(), EXTRA_MIGRATION];
  await withClient(
    'dozor_owner',
    async (owner) => {
      await owner.query('BEGIN');
      try {
        const { rows } = await owner.query<{ marks: boolean; meta: boolean }>(
          `SELECT to_regclass('public.migration_marks') IS NOT NULL AS marks, to_regclass('public."SequelizeMeta"') IS NOT NULL AS meta`,
        );
        // The global setup made the list (sequelize-cli never drops it); without it there is nothing to repair.
        if (rows[0]?.meta === true) {
          const marked = rows[0].marks ? (await owner.query<{ name: string }>('SELECT name FROM public.migration_marks')).rows.map((row) => `${row.name}.cjs`) : [];
          const listed = (await owner.query<{ name: string }>('SELECT name FROM public."SequelizeMeta"')).rows.map((row) => row.name);
          for (const file of files) {
            if (marked.includes(file) && !listed.includes(file)) await owner.query('INSERT INTO public."SequelizeMeta" (name) VALUES ($1)', [file]);
            if (!marked.includes(file) && listed.includes(file)) await owner.query('DELETE FROM public."SequelizeMeta" WHERE name = $1', [file]);
          }
        }
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
    },
    name,
  );
}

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
 * - a child that is still running (its test timed out) is killed with its process tree and awaited first (killLive), so nothing writes to
 *   the slots any more; a nested run killed in the middle may have left them in any state of its step tests, so then the list of
 *   sequelize-cli is set to what is applied (listAsMarked);
 * - the migration 9000 is known only to the copy, so it is taken back there, with the sequelize-cli of the copy, at most twice and only
 *   while `db:migrate:status` still lists it as up. The result of those undo runs is not asserted: a test above may have stopped before 9000
 *   was applied, or after a half run, and the teardown must still clean up the copy and the slots;
 * - the junctions go first (rmdirSync, never recursive), then the copy, so nothing behind them is ever deleted; also when the repair above
 *   fails, whose error is then the one thrown;
 * - then the package resets each slot with its own migrations (undoAll, then db:migrate, both through cliOk). If 9000 were still applied,
 *   the package could not undo it (the file is not in its migrations), cliOk throws and the run is red: a slot is never left with an
 *   unknown migration silently. Any later run resets the slots again in its global setup.
 * Its limit: the five calls of sequelize-cli per slot for 9000 at their own limit, and about 100 calls per slot (undoAll takes one step at a
 * time; synchronous, so they end before the hook does) on a loaded machine.
 */
afterAll(async () => {
  await killLive();
  try {
    for (const name of DATABASES) await listAsMarked(name);
    // The migration 9000 is known only to the copy, and it is the last one: take it back there, the package does the rest.
    const extraApplied = new RegExp(`^up ${EXTRA_MIGRATION.replace('.', '[.]')}`, 'm');
    for (const name of DATABASES) {
      for (let step = 0; step < 2 && extraApplied.test((await sequelize(name, 'db:migrate:status')).output); step += 1) await sequelize(name, 'db:migrate:undo');
    }
  } finally {
    // The links first, so that nothing behind them can be deleted.
    for (const link of links()) if (existsSync(link)) rmdirSync(link);
    rmSync(copy, { recursive: true, force: true });
  }
  for (const name of DATABASES) {
    undoAll(name);
    cliOk(name, 'db:migrate');
  }
}, 5 * DATABASES.length * SEQUELIZE_TIMEOUT_MS + 2_400_000);
// A test that timed out leaves its child running: it must not write to the slots during the next test.
afterEach(killLive, 2 * MARGIN_MS);

describe('an area of another task', () => {
  it('is recorded with the tool of the package', { timeout: SEQUELIZE_TIMEOUT_MS + CHILD_TIMEOUT_MS + MARGIN_MS }, async () => {
    const migrated = await sequelize(MAIN, 'db:migrate');
    expect(migrated.status, migrated.output).toBe(0);
    const recorded = await run(['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'config/record.mjs', MAIN, '^extra_']);
    expect(recorded.status, recorded.output).toBe(0);
    const parsed = JSON.parse(recorded.output) as { recorded: { policies: object; views: object }; migrations: Record<string, string> };
    expect(Object.keys(parsed.recorded.policies)).toEqual(['extra_orders.tenant']);
    expect(Object.keys(parsed.recorded.views)).toEqual(['extra_results_1h', 'extra_results_of_org']);
    const own = Object.fromEntries(Object.entries(parsed.migrations).filter(([file]) => file === EXTRA_MIGRATION));
    writeFileSync(path.join(database, 'src', 'models', 'extra', 'recorded.ts'), recordedFile(parsed.recorded, own));
  });

  it('compiles and passes the unit tests of the package, unchanged', { timeout: 2 * CHILD_TIMEOUT_MS + MARGIN_MS }, async () => {
    const types = await run(['node_modules/typescript/bin/tsc', '--noEmit']);
    expect(types.status, types.output).toBe(0);
    const unit = await run([VITEST, 'run', '--config', '../../vitest.workspace.ts']);
    expect(unit.status, unit.output.slice(-3_000)).toBe(0);
  });

  it('passes the catalog, isolation, model and migration tests of the package, unchanged, up-down-up included', { timeout: 2 * INTEGRATION_TIMEOUT_MS + MARGIN_MS }, async () => {
    const result = await integration(['catalog', 'rls', 'models']);
    expect(result.status, result.output.slice(-4_000)).toBe(0);
    expect(result.output).toMatch(/Test Files {2}3 passed/);
    // The tests left out are skipped on purpose here: the verbose reporter replaces the one of the config that makes a skipped test red,
    // and every test that must run is asserted by its name instead.
    const migrations = await integration(['migrations'], ['--reporter=verbose', '--testNamePattern', ROUND_TRIP_PATTERN]);
    expect(migrations.status, migrations.output.slice(-4_000)).toBe(0);
    expect(migrations.output).toMatch(/Test Files {2}1 passed/);
    for (const name of ROUND_TRIP) expect(migrations.output, name).toMatch(new RegExp(`^ *✓ [^\\n]* > ${escape(name)} \\d+ms$`, 'm'));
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
  ])('%s of it is red', { timeout: INTEGRATION_TIMEOUT_MS + MARGIN_MS }, async (_name, from, to, problem) => {
    const file = path.join(database, 'src', 'models', 'extra', 'area.ts');
    expect(AREA).toMatch(from);
    writeFileSync(file, AREA.replace(from, () => to));
    try {
      const result = await integration(['catalog']);
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(problem);
    } finally {
      writeFileSync(file, AREA);
    }
  });

  it('a table nobody makes rows for is red in the isolation tests', { timeout: INTEGRATION_TIMEOUT_MS + MARGIN_MS }, async () => {
    const file = path.join(database, 'src', 'models', 'extra', 'area.ts');
    writeFileSync(file, AREA.replace(/await query\('INSERT INTO extra_orders[^\n]*\n/, () => '\n').replace('const { orgId, serviceId, envId, checkId } = ids;', () => 'const { orgId, checkId } = ids;'));
    try {
      const result = await integration(['rls']);
      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(/tenant table extra_orders/);
    } finally {
      writeFileSync(file, AREA);
    }
  });
});
