// Migrations and seeders through the real sequelize-cli. Runs before nothing and leaves both slots migrated and without data.
// The step tests compare dumpCatalog (src/client/catalog.ts), normalised. What that dump does NOT show, so a migration that changes only
// this is not caught here: storage and statistics settings of columns, extended statistics, casts, operators, collations, ranges,
// publications, security labels, comments of roles, row data. "The step test itself" proves for every kind it does show that a change is seen.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { Sequelize } from 'sequelize';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dumpCatalog } from '../catalog.ts';
import { ACCESS, AREAS, migrationHash } from './areas.ts';
import { asContext, cli, undoAll, cliOk, connect, DATABASES, failure, MAIN, migrationFiles, PACKAGE, params, type Role, stateOf as sqlState, withClient } from './support.ts';

type Run = (sql: string) => Promise<[Record<string, unknown>[], unknown]>;
type Steps = { up: (string | ((q: Run) => Promise<void>))[]; down: string[] };
interface Frame {
  migration: (file: string, list: { up: (string | ((q: Run) => Promise<void>))[]; down: string[] }) => {
    up: (queryInterface: unknown) => Promise<void>;
    down: (queryInterface: unknown) => Promise<void>;
    steps: { up: (string | ((q: Run) => Promise<void>))[]; down: string[] };
  };
  withoutForce: (q: Run, tables: string[], work: (q: Run) => Promise<unknown>) => Promise<void>;
  LOCK_KEY: number;
}
const load = createRequire(import.meta.url);
const frame = load(path.join(PACKAGE, 'config', 'migration.cjs')) as Frame;
const stepsOf = (file: string) => (load(path.join(PACKAGE, 'migrations', file)) as ReturnType<Frame['migration']>).steps;

// A Timescale refresh can race DROP VIEW on these two aggregate migrations. Retry the whole
// transaction only after the migration frame confirms that PostgreSQL aborted it. Never replay a CLI batch.
async function aggregateStep(file: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!['0002-01-results.cjs', '0003-98-latency-histogram-nulls.cjs'].includes(file) ||
        !(error instanceof Error) || error.message !== 'migration failed, nothing was changed (SQLSTATE 40P01)') throw error;
    await run();
  }
}

function testMigration(file: string, steps = stepsOf(file)): ReturnType<Frame['migration']> {
  const step = frame.migration(file, steps);
  return { steps: step.steps, up: (qi) => aggregateStep(file, () => step.up(qi)), down: (qi) => aggregateStep(file, () => step.down(qi)) };
}

// An undo sequence can stop after some files are already down. Restore from SequelizeMeta
// for the next test, but never retry the CLI undo or turn its failure into a pass.
function rollbackSlot(database: string, undo: () => void = () => undoAll(database), migrate: () => void = () => cliOk(database, 'db:migrate')): void {
  try {
    undo();
  } catch (first) {
    try {
      migrate();
    } catch (second) {
      throw new AggregateError([first, second], `${database}: rollback and recovery failed: ${messageOf(first)}`, { cause: first });
    }
    throw first;
  }
}

/** A migration of the test, under a name of its own. */
const named = (list: Steps, name = '9999-test') => frame.migration(`${name}.cjs`, list);
/** Takes the mark of a migration of the test away, whatever became of it. */
async function forget(name = '9999-test'): Promise<void> {
  if (!/^\d{4}-[a-z]+$/.test(name)) throw new Error('not a name of a test migration');
  const sql = `DO $$ BEGIN IF to_regclass('public.migration_marks') IS NOT NULL THEN DELETE FROM public.migration_marks WHERE name = '${name}'; END IF; END $$`;
  await withClient('dozor_owner', (owner) => owner.query(sql));
}
// Every call of sequelize-cli through the db:* scripts starts two processes: a test with several of them needs minutes on a busy machine.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 900_000 });
const opened: Sequelize[] = [];
/** What sequelize-cli hands to a migration. */
function queryInterface(role: Role = 'dozor_owner', database: string = MAIN) {
  const { host, port, user, password } = params(role, database);
  const sequelize = new Sequelize({ dialect: 'postgres', dialectModule: pg, host, port, username: user, password, database, logging: false });
  opened.push(sequelize);
  return sequelize.getQueryInterface();
}
const dump = (database: string = MAIN): Promise<string[]> => withClient('dozor_owner', dumpCatalog, database);
/**
 * The catalog as a step test compares it: sorted, without the placeholders of dropped columns (Postgres keeps them in pg_attribute for good)
 * and with the number of a column replaced by its place among the live ones. Names, never OIDs: dumpCatalog prints names only.
 */
function normalise(lines: readonly string[]): string[] {
  const kept = lines.filter((line) => !/^column .*\.pg\.dropped\.\d+\./.test(line));
  // The number of a column becomes its place among the columns that live: the order stays visible, a column added again at the end equals
  // the original one, a column that moved does not.
  const columns = new Map<string, number[]>();
  for (const line of kept) {
    const match = /^column (\S+ \S+) (\d+) /.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) columns.set(match[1], [...(columns.get(match[1]) ?? []), Number(match[2])].sort((a, b) => a - b));
  }
  return kept
    .map((line) => {
      const match = /^column (\S+ \S+) (\d+) /.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) return line;
      const place = (columns.get(match[1]) ?? []).indexOf(Number(match[2])) + 1;
      return `${line.slice(0, match[0].length - match[2].length - 1)}${place.toString().padStart(4, '0')} ${line.slice(match[0].length)}`;
    })
    .sort();
}
const catalog = async (database: string = MAIN): Promise<string[]> => normalise(await dump(database));
/** What is wrong with one migration: it changes nothing, its down does not restore the catalog, its second up differs from the first. */
async function stepProblems(migration: ReturnType<Frame['migration']>): Promise<string[]> {
  const problems: string[] = [];
  const before = await catalog();
  const qi = queryInterface();
  await migration.up(qi);
  const first = await catalog();
  if (JSON.stringify(first) === JSON.stringify(before)) problems.push('up changes nothing');
  await migration.down(qi);
  if (JSON.stringify(await catalog()) !== JSON.stringify(before)) return [...problems, 'down leaves another catalog'];
  await migration.up(qi);
  if (JSON.stringify(await catalog()) !== JSON.stringify(first)) problems.push('second up differs from the first');
  await migration.down(qi);
  return problems;
}
/** A migration a test applied itself (not through sequelize-cli), by its file. */
interface Applied {
  readonly file: string;
  readonly down: () => Promise<void>;
}
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/**
 * Runs `work`, then, whatever happened, takes back the migrations it left applied (`left()`, oldest first) newest first and runs `migrate`
 * (db:migrate): the slot is migrated again for the tests after it. The first error is the one thrown, as it is; a later one (a down of
 * the cleanup, named with the slot and its file and with the error of the down as cause, or db:migrate) is not lost: with more than
 * one, an AggregateError of all of them in their order is thrown, the first also its cause and in its message. A failed down ends the
 * cleanup: the migrations under it are still needed by it.
 */
async function restoring(database: string, work: () => Promise<void>, left: () => readonly Applied[], migrate: () => void): Promise<void> {
  const errors: unknown[] = [];
  try {
    await work();
  } catch (error) {
    errors.push(error);
  }
  for (const migration of [...left()].reverse()) {
    try {
      await migration.down();
    } catch (error) {
      errors.push(new Error(`${database}: the down of ${migration.file} in the cleanup of the step test failed`, { cause: error }));
      break;
    }
  }
  try {
    migrate();
  } catch (error) {
    errors.push(error);
  }
  const [first] = errors;
  if (errors.length === 1) throw first;
  if (errors.length > 1) {
    throw new AggregateError(errors, `${database}: ${String(errors.length)} failures, the first: ${messageOf(first)}`, { cause: first });
  }
}
/** The migration files after `file`, oldest first. */
const laterThan = (file: string): string[] => {
  const files = migrationFiles();
  return files.slice(files.indexOf(file) + 1);
};
/**
 * A rollback to `file` takes the later migrations back first, newest first, as a real rollback does. A step test that ran the down and
 * up of an older migration with the later ones still applied fails (0004-18: a policy of 0004-22 reads telegram_claims, 2BP01) or leaves
 * the slot with the older definition of an object a later one changed (0004-03 set outbox_kind_check to its own kinds and dropped those
 * of 0004-20, T-458). Runs `work` with them taken back, then applies them again, oldest first, whatever happened: the slot ends migrated
 * for the tests after it. The first error is the one thrown; with more, an AggregateError of all, the first its cause. A failed up ends
 * the restore: the ones after it need it.
 */
async function withLaterTakenBack(file: string, qi: ReturnType<typeof queryInterface>, work: () => Promise<void>): Promise<void> {
  const later = laterThan(file).map((name) => ({ name, migration: testMigration(name) }));
  const errors: unknown[] = [];
  let taken = 0;
  try {
    for (const { migration } of [...later].reverse()) {
      await migration.down(qi);
      taken += 1;
    }
    await work();
  } catch (error) {
    errors.push(error);
  }
  for (const { name, migration } of later.slice(later.length - taken)) {
    try {
      await migration.up(qi);
    } catch (error) {
      errors.push(new Error(`${MAIN}: the up of ${name} after the step test of ${file} failed`, { cause: error }));
      break;
    }
  }
  const [first] = errors;
  if (errors.length === 1) throw first;
  if (errors.length > 1) throw new AggregateError(errors, `${MAIN}: ${String(errors.length)} failures, the first: ${messageOf(first)}`, { cause: first });
}
const applied = (database: string = MAIN): Promise<string[]> =>
  withClient(
    'dozor_owner',
    async (client) => (await client.query<{ name: string }>('SELECT name FROM "SequelizeMeta" ORDER BY 1')).rows.map((row) => row.name),
    database,
  );

afterEach(async () => {
  await forget();
  for (const sequelize of opened.splice(0)) await sequelize.close();
});

describe.each(DATABASES.map((database) => ({ database })))('$database', ({ database }) => {
  it('up, down, up leaves an identical catalog, down leaves nothing', async () => {
    // Columns that were dropped stay in pg_attribute of a table that lives on: only a real round trip shows them.
    const up1 = await dump(database);
    const relations = up1.flatMap((line) => /^relation public (\S+) /.exec(line)?.[1] ?? []);
    const declared = [ACCESS.tables, ACCESS.views ?? {}, ACCESS.sequences ?? {}].flatMap((kind) => Object.keys(kind));
    expect(relations.sort()).toEqual([...new Set([...declared, ...Object.keys(ACCESS.withoutRls)])].filter((n) => !['SequelizeMeta', 'migration_marks'].includes(n)).sort());
    rollbackSlot(database);
    expect(await applied(database)).toEqual([]);
    const empty1 = await dump(database);
    await withClient('dozor_owner', async (owner) => expect((await owner.query(`SELECT to_regclass('public.migration_marks') AS t`)).rows).toEqual([{ t: null }]), database);
    // What is left: schemas, extensions and the database with their comments, rights, and the jobs of Timescale itself (no hypertable).
    const made =
      /^(?:(?:relation|column|constraint|index|policy|trigger|function|aggregate|type|enum|domain|sequence|rule|event trigger|timescale (?:hypertable|dimension|compression|cagg|job on)) |comment (?!(?:schema|extension|database) ))/;
    expect(empty1.filter((line) => made.test(line))).toEqual([]);
    cliOk(database, 'db:migrate');
    const up2 = await dump(database);
    expect(up2).toEqual(up1);
    rollbackSlot(database);
    expect(await dump(database)).toEqual(empty1);
    cliOk(database, 'db:migrate');
    expect(await dump(database)).toEqual(up1);
  });

  it('one step back and forward at a time', async () => {
    const full = await catalog(database);
    const levels = [full];
    while (levels.length <= migrationFiles().length) {
      rollbackSlot(database, () => cliOk(database, 'db:migrate:undo'));
      levels.push(await catalog(database));
    }
    // Every step changes the contents of the catalog, not just the number of its lines.
    expect(new Set(levels.map((level) => JSON.stringify(level))).size).toBe(levels.length);
    cliOk(database, 'db:migrate');
    expect(await catalog(database)).toEqual(full);
  });

  it('every migration: down restores the catalog of the step before, up again gives the same catalog', async () => {
    const files = migrationFiles();
    rollbackSlot(database);
    const fresh = [await catalog(database)];
    const migrations = files.map((file) => testMigration(file));
    const qi = queryInterface('dozor_owner', database);
    // How many of the migrations are up now (the first ones): a failure of an expectation must not leave the slot half migrated.
    let top = 0;
    const left = (): Applied[] => migrations.slice(0, top).map((migration, i) => ({ file: files[i] ?? '', down: () => migration.down(qi) }));
    await restoring(database, async () => {
      for (const migration of migrations) {
        await migration.up(qi);
        top += 1;
        fresh.push(await catalog(database));
      }
      for (let step = files.length; step >= 1; step -= 1) {
        const migration = migrations[step - 1];
        if (migration === undefined) throw new Error('no migration');
        for (const round of [1, 2]) {
          await migration.down(qi);
          top = step - 1;
          expect(await catalog(database), `${files[step - 1]} down, round ${round}`).toEqual(fresh[step - 1]);
          if (round === 1) {
            await migration.up(qi);
            top = step;
            expect(await catalog(database), `${files[step - 1]} up again`).toEqual(fresh[step]);
          }
        }
      }
    }, left, () => {
      cliOk(database, 'db:migrate');
    });
    expect(await catalog(database)).toEqual(fresh[files.length]);
  });

  it('every file is a .cjs migration and is applied', async () => {
    const files = migrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) expect(file).toMatch(/^\d{4}[a-z0-9-]*\.cjs$/);
    expect(await applied(database)).toEqual(files);
  });
});

describe('the step test itself', () => {
  /** An enum value cannot be dropped: a correct down makes the type again. */
  const ENUM_AGAIN = `ALTER TYPE public.zz_e RENAME TO zz_e_old; CREATE TYPE public.zz_e AS ENUM ('a', 'b'); DROP TYPE public.zz_e_old`;
  const SEQUENCE = 'ALTER SEQUENCE public.zz_s';
  const FUNCTION = 'ALTER FUNCTION public.zz_g(int)';
  const DOMAIN = 'ALTER DOMAIN public.zz_d';
  /** The retention job of zz_ts, whatever its id. */
  const RETENTION_JOB = `FROM timescaledb_information.jobs j WHERE j.hypertable_schema = 'public' AND j.hypertable_name = 'zz_ts' AND j.proc_name = 'policy_retention'`;
  /**
   * A change and its correct down. `seen`: the lines of dumpCatalog of its kind, of which at least one must show it (another kind, such as
   * the columns of the compressed table of Timescale, may show it too: then the kind itself would not be proven).
   */
  const GOOD: Record<string, { up: string; down: string; seen?: RegExp }> = {
    column: { up: `ALTER TABLE public.zz_step ADD COLUMN extra text NOT NULL DEFAULT 'x'`, down: 'ALTER TABLE public.zz_step DROP COLUMN extra' },
    default: { up: 'ALTER TABLE public.zz_step ALTER COLUMN id SET DEFAULT 5', down: 'ALTER TABLE public.zz_step ALTER COLUMN id DROP DEFAULT' },
    nullability: { up: 'ALTER TABLE public.zz_step ALTER COLUMN id SET NOT NULL', down: 'ALTER TABLE public.zz_step ALTER COLUMN id DROP NOT NULL' },
    type: { up: 'ALTER TABLE public.zz_step ALTER COLUMN id TYPE bigint', down: 'ALTER TABLE public.zz_step ALTER COLUMN id TYPE int' },
    constraint: { up: 'ALTER TABLE public.zz_step ADD CONSTRAINT zz_c CHECK (id > 0)', down: 'ALTER TABLE public.zz_step DROP CONSTRAINT zz_c' },
    index: { up: 'CREATE INDEX zz_i ON public.zz_step (id)', down: 'DROP INDEX public.zz_i' },
    trigger: {
      up: 'CREATE TRIGGER zz_t BEFORE INSERT ON public.zz_step FOR EACH ROW EXECUTE FUNCTION public.zz_trg()',
      down: 'DROP TRIGGER zz_t ON public.zz_step',
    },
    function: { up: `CREATE FUNCTION public.zz_f() RETURNS int LANGUAGE sql AS 'SELECT 1'`, down: 'DROP FUNCTION public.zz_f()' },
    grant: { up: 'GRANT SELECT ON public.zz_step TO dozor_app', down: 'REVOKE SELECT ON public.zz_step FROM dozor_app' },
    'column grant': { up: 'GRANT UPDATE (id) ON public.zz_step TO dozor_app', down: 'REVOKE UPDATE (id) ON public.zz_step FROM dozor_app' },
    policy: { up: 'CREATE POLICY zz_p ON public.zz_step USING (true)', down: 'DROP POLICY zz_p ON public.zz_step' },
    rls: { up: 'ALTER TABLE public.zz_step ENABLE ROW LEVEL SECURITY', down: 'ALTER TABLE public.zz_step DISABLE ROW LEVEL SECURITY' },
    'force rls': { up: 'ALTER TABLE public.zz_step FORCE ROW LEVEL SECURITY', down: 'ALTER TABLE public.zz_step NO FORCE ROW LEVEL SECURITY' },
    sequence: { up: 'CREATE SEQUENCE public.zz_seq', down: 'DROP SEQUENCE public.zz_seq' },
    view: { up: 'CREATE VIEW public.zz_v AS SELECT id FROM public.zz_step', down: 'DROP VIEW public.zz_v' },
    // T-257: the kinds the dump did not show before
    'enum label': { up: `ALTER TYPE public.zz_e RENAME VALUE 'a' TO 'x'`, down: `ALTER TYPE public.zz_e RENAME VALUE 'x' TO 'a'`, seen: /^enum public zz_e / },
    'enum order': { up: `ALTER TYPE public.zz_e ADD VALUE 'c' BEFORE 'a'`, down: ENUM_AGAIN, seen: /^enum public zz_e / },
    'sequence start': { up: `${SEQUENCE} START WITH 10`, down: `${SEQUENCE} START WITH 1`, seen: /^sequence public zz_s / },
    'sequence increment': { up: `${SEQUENCE} INCREMENT BY 5`, down: `${SEQUENCE} INCREMENT BY 1`, seen: /^sequence public zz_s / },
    'sequence bounds': { up: `${SEQUENCE} MINVALUE 0 MAXVALUE 1000`, down: `${SEQUENCE} NO MINVALUE NO MAXVALUE`, seen: /^sequence public zz_s / },
    'sequence cache': { up: `${SEQUENCE} CACHE 20`, down: `${SEQUENCE} CACHE 1`, seen: /^sequence public zz_s / },
    'sequence cycle': { up: `${SEQUENCE} CYCLE`, down: `${SEQUENCE} NO CYCLE`, seen: /^sequence public zz_s / },
    'sequence type': { up: `${SEQUENCE} AS integer`, down: `${SEQUENCE} AS bigint`, seen: /^sequence public zz_s / },
    'sequence owner column': { up: `${SEQUENCE} OWNED BY public.zz_step.id`, down: `${SEQUENCE} OWNED BY NONE`, seen: /^sequence public zz_s .* owned a zz_step\.id$/ },
    'function strict': { up: `${FUNCTION} STRICT`, down: `${FUNCTION} CALLED ON NULL INPUT`, seen: /^function zz_g\(integer\) / },
    'function volatility': { up: `${FUNCTION} IMMUTABLE`, down: `${FUNCTION} VOLATILE`, seen: /^function zz_g\(integer\) / },
    'function parallel': { up: `${FUNCTION} PARALLEL SAFE`, down: `${FUNCTION} PARALLEL UNSAFE`, seen: /^function zz_g\(integer\) / },
    'function cost': { up: `${FUNCTION} COST 5`, down: `${FUNCTION} COST 100`, seen: /^function zz_g\(integer\) / },
    'function setting': { up: `${FUNCTION} SET work_mem = '1MB'`, down: `${FUNCTION} RESET work_mem`, seen: /^function zz_g\(integer\) / },
    'function argument default': {
      up: `CREATE OR REPLACE FUNCTION public.zz_g(x int DEFAULT 1) RETURNS int LANGUAGE sql AS 'SELECT x'`,
      // a default cannot be taken away by CREATE OR REPLACE
      down: `DROP FUNCTION public.zz_g(int); CREATE FUNCTION public.zz_g(x int) RETURNS int LANGUAGE sql AS 'SELECT x'`,
      seen: /^function zz_g\(integer\) .* args\(x integer DEFAULT 1\) /,
    },
    'table comment': { up: `COMMENT ON TABLE public.zz_step IS 'x'`, down: 'COMMENT ON TABLE public.zz_step IS NULL', seen: /^comment table public\.zz_step 'x'$/ },
    'column comment': { up: `COMMENT ON COLUMN public.zz_step.a IS 'x'`, down: 'COMMENT ON COLUMN public.zz_step.a IS NULL', seen: /^comment table column public\.zz_step\.a 'x'$/ },
    'function comment': { up: `COMMENT ON FUNCTION public.zz_g(int) IS 'x'`, down: 'COMMENT ON FUNCTION public.zz_g(int) IS NULL', seen: /^comment function public\.zz_g\(integer\) 'x'$/ },
    'domain not null': { up: `${DOMAIN} SET NOT NULL`, down: `${DOMAIN} DROP NOT NULL`, seen: /^domain public zz_d / },
    'domain default': { up: `${DOMAIN} SET DEFAULT 1`, down: `${DOMAIN} DROP DEFAULT`, seen: /^domain public zz_d / },
    'domain check': { up: `${DOMAIN} ADD CONSTRAINT zz_dc CHECK (VALUE > 0)`, down: `${DOMAIN} DROP CONSTRAINT zz_dc`, seen: /^domain constraint public zz_d zz_dc / },
    'timescale policy': {
      up: `SELECT remove_retention_policy('public.zz_ts')`,
      down: `SELECT add_retention_policy('public.zz_ts', INTERVAL '30 days')`,
      seen: /^timescale job on public\.zz_ts .*"proc_name": "policy_retention"/,
    },
    'timescale policy schedule': {
      up: `SELECT alter_job(j.job_id, schedule_interval => INTERVAL '2 hours') ${RETENTION_JOB}`,
      down: `SELECT alter_job(j.job_id, schedule_interval => INTERVAL '1 day') ${RETENTION_JOB}`,
      seen: /^timescale job on public\.zz_ts .*"schedule_interval": "02:00:00"/,
    },
    'timescale policy config': {
      up: `SELECT alter_job(j.job_id, config => jsonb_set(j.config, '{drop_after}', '"60 days"')) ${RETENTION_JOB}`,
      down: `SELECT alter_job(j.job_id, config => jsonb_set(j.config, '{drop_after}', '"30 days"')) ${RETENTION_JOB}`,
      seen: /^timescale job on public\.zz_ts .* \{"drop_after": "60 days"\}$/,
    },
    'timescale compression policy': {
      up: `SELECT add_compression_policy('public.zz_ts', INTERVAL '7 days')`,
      down: `SELECT remove_compression_policy('public.zz_ts')`,
      seen: /^timescale job on public\.zz_ts .*"proc_name": "policy_compression"/,
    },
    'timescale chunk interval': {
      up: `SELECT set_chunk_time_interval('public.zz_ts', INTERVAL '2 days')`,
      down: `SELECT set_chunk_time_interval('public.zz_ts', INTERVAL '1 day')`,
      seen: /^timescale dimension public\.zz_ts .*"interval_length": 172800000000/,
    },
    'timescale compression settings': {
      up: `ALTER TABLE public.zz_ts SET (timescaledb.compress_segmentby = 'v')`,
      down: `ALTER TABLE public.zz_ts SET (timescaledb.compress_segmentby = '')`,
      seen: /^timescale compression zz_ts .*"segmentby": \["v"\]/,
    },
  };
  const cleanup = (): Promise<unknown> =>
    withClient('dozor_owner', (owner) =>
      owner.query(
        // Timescale refuses to drop a hypertable together with other objects in one statement.
        `DROP TABLE IF EXISTS public.zz_ts CASCADE; DROP TABLE IF EXISTS public.zz_step CASCADE; DROP SEQUENCE IF EXISTS public.zz_seq, public.zz_s;
         DROP FUNCTION IF EXISTS public.zz_f(), public.zz_trg(), public.zz_g(int); DROP TYPE IF EXISTS public.zz_e, public.zz_e_old;
         DROP DOMAIN IF EXISTS public.zz_d`,
      ),
    );
  beforeEach(async () => {
    await cleanup();
    await withClient('dozor_owner', (owner) =>
      owner.query(
        `CREATE TABLE public.zz_step (id int, a text, b text); REVOKE ALL ON public.zz_step FROM PUBLIC, dozor_app, dozor_system;
         CREATE FUNCTION public.zz_trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
         CREATE FUNCTION public.zz_g(x int) RETURNS int LANGUAGE sql AS 'SELECT x';
         CREATE SEQUENCE public.zz_s; CREATE TYPE public.zz_e AS ENUM ('a', 'b'); CREATE DOMAIN public.zz_d AS int;
         CREATE TABLE public.zz_ts (time timestamptz NOT NULL, v int); SELECT create_hypertable('public.zz_ts', by_range('time', INTERVAL '1 day'));
         SELECT add_retention_policy('public.zz_ts', INTERVAL '30 days');
         ALTER TABLE public.zz_ts SET (timescaledb.compress, timescaledb.compress_orderby = 'time DESC', timescaledb.compress_segmentby = '')`,
      ),
    );
  });
  afterEach(cleanup);

  const names = Object.keys(GOOD);
  const kinds = names.filter((name) => GOOD[name]?.seen !== undefined);
  it.each(kinds)('%s: the lines of its kind show it', async (name) => {
    const { up, down, seen } = GOOD[name] ?? { up: '', down: '' };
    const before = await catalog();
    const step = named({ up: [up], down: [down] });
    await step.up(queryInterface());
    const after = await catalog();
    await step.down(queryInterface());
    const changed = [...before.filter((line) => !after.includes(line)), ...after.filter((line) => !before.includes(line))];
    expect(changed.filter((line) => seen?.test(line) === true), changed.join('\n')).not.toEqual([]);
    expect(await catalog()).toEqual(before);
  });

  it.each(names)('%s: a correct down passes', async (name) => {
    const { up, down } = GOOD[name] ?? { up: '', down: '' };
    expect(await stepProblems(named({ up: [up], down: [down] }))).toEqual([]);
  });

  it.each(names)('%s: a down that forgets to undo it fails', async (name) => {
    const { up } = GOOD[name] ?? { up: '' };
    expect(await stepProblems(named({ up: [up], down: ['SELECT 1'] }))).toContain('down leaves another catalog');
  });

  it('a column that is added and dropped leaves a placeholder in the raw dump and none in the normalised one', async () => {
    const { up, down } = GOOD.column ?? { up: '', down: '' };
    const raw = await dump();
    const before = await catalog();
    await named({ up: [up], down: [down] }).up(queryInterface());
    await named({ up: [up], down: [down] }).down(queryInterface());
    expect(await dump()).not.toEqual(raw);
    expect(await catalog()).toEqual(before);
  });

  it('a column added again at the end is the same column; one that moved is not', async () => {
    const table = 'ALTER TABLE public.zz_step';
    expect(await stepProblems(named({ up: [`${table} DROP COLUMN b`], down: [`${table} ADD COLUMN b text`] }))).toEqual([]);
    const moved = named({ up: [`${table} ADD COLUMN extra int`], down: [`${table} DROP COLUMN extra, DROP COLUMN a; ${table} ADD COLUMN a text`] });
    expect(await stepProblems(moved)).toEqual(['down leaves another catalog']);
  });

  it('a second up that differs from the first is reported', async () => {
    let runs = 0;
    const change = (q: Run): Promise<void> => {
      runs += 1;
      return q(`ALTER TABLE public.zz_step ADD COLUMN c${runs} text`).then(() => undefined);
    };
    const list = named({ up: [change], down: ['ALTER TABLE public.zz_step DROP COLUMN IF EXISTS c1, DROP COLUMN IF EXISTS c2'] });
    expect(await stepProblems(list)).toEqual(['second up differs from the first']);
  });

  it('a step that changes nothing is reported', async () => {
    expect(await stepProblems(named({ up: ['SELECT 1'], down: ['SELECT 1'] }))).toContain('up changes nothing');
  });
});

describe('CLI rollback recovery', () => {
  it('leaves a successful undo in place', () => {
    const migrate = vi.fn();
    rollbackSlot('slot', vi.fn(), migrate);
    expect(migrate).not.toHaveBeenCalled();
  });
  it('restores a partial rollback once and keeps the original failure', () => {
    const first = new Error('undo failed');
    const undo = vi.fn(() => { throw first; });
    const migrate = vi.fn();
    expect(() => rollbackSlot('slot', undo, migrate)).toThrow(first);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(migrate).toHaveBeenCalledTimes(1);
  });
  it('preserves both failures in order', () => {
    const first = new Error('undo failed');
    const second = new Error('recovery failed');
    expect(() => rollbackSlot('slot', () => { throw first; }, () => { throw second; })).toThrow(
      expect.objectContaining({ cause: first, errors: [first, second] }),
    );
  });
});

describe('transactional aggregate retries', () => {
  const file = '0003-98-latency-histogram-nulls.cjs';
  const deadlock = new Error('migration failed, nothing was changed (SQLSTATE 40P01)');
  it('replays a rolled back aggregate step once', async () => {
    const run = vi.fn<() => Promise<void>>().mockRejectedValueOnce(deadlock).mockResolvedValue(undefined);
    await aggregateStep(file, run);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('reports the second failure without another retry', async () => {
    const run = vi.fn<() => Promise<void>>().mockRejectedValue(deadlock);
    await expect(aggregateStep(file, run)).rejects.toBe(deadlock);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('keeps other errors and other migrations intact', async () => {
    const other = new Error('SQLSTATE 40P01');
    const run = vi.fn<() => Promise<void>>().mockRejectedValueOnce(other).mockRejectedValue(deadlock);
    await expect(aggregateStep(file, run)).rejects.toBe(other);
    await expect(aggregateStep('9999-test.cjs', run)).rejects.toBe(deadlock);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('the cleanup of the step test', () => {
  const SLOT = 'dozor_t000';
  const ran: string[] = [];
  const migration = (file: string, fails = false): Applied => ({
    file,
    down: () => {
      ran.push(`down ${file}`);
      return fails ? Promise.reject(new Error(`down of ${file} broke`)) : Promise.resolve();
    },
  });
  const migrate = (fails = false) => (): void => {
    ran.push('db:migrate');
    if (fails) throw new Error('db:migrate broke');
  };
  const passes = (): Promise<void> => Promise.resolve();
  beforeEach(() => {
    ran.length = 0;
  });

  it('after a test that passed it takes back what is left, newest first, and runs db:migrate', async () => {
    await restoring(SLOT, passes, () => [migration('0001-a.cjs'), migration('0002-b.cjs')], migrate());
    expect(ran).toEqual(['down 0002-b.cjs', 'down 0001-a.cjs', 'db:migrate']);
  });

  it('nothing left: only db:migrate', async () => {
    await restoring(SLOT, passes, () => [], migrate());
    expect(ran).toEqual(['db:migrate']);
  });

  it('what is left is asked after the test: the migrations it took back itself are not taken back again', async () => {
    let top = 2;
    const all = [migration('0001-a.cjs'), migration('0002-b.cjs')];
    const work = (): Promise<void> => {
      top = 1;
      return Promise.reject(new Error('expected 1 to be 2'));
    };
    await failure(() => restoring(SLOT, work, () => all.slice(0, top), migrate()));
    expect(ran).toEqual(['down 0001-a.cjs', 'db:migrate']);
  });

  it('the error of the test is thrown as it is, after the cleanup and db:migrate', async () => {
    const first = new Error('expected 1 to be 2');
    const error = await failure(() => restoring(SLOT, () => Promise.reject(first), () => [migration('0001-a.cjs')], migrate()));
    expect(error).toBe(first);
    expect(ran).toEqual(['down 0001-a.cjs', 'db:migrate']);
  });

  it('a failing down of the cleanup names the slot and the file, has the error of the down as cause, ends the cleanup, and db:migrate still runs', async () => {
    const left = (): Applied[] => [migration('0001-a.cjs'), migration('0002-b.cjs', true), migration('0003-c.cjs')];
    const error = await failure(() => restoring(SLOT, passes, left, migrate()));
    expect(ran).toEqual(['down 0003-c.cjs', 'down 0002-b.cjs', 'db:migrate']);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AggregateError);
    expect(error).toMatchObject({
      message: 'dozor_t000: the down of 0002-b.cjs in the cleanup of the step test failed',
      cause: { message: 'down of 0002-b.cjs broke' },
    });
  });

  it('a failing db:migrate alone is thrown as it is', async () => {
    const error = await failure(() => restoring(SLOT, passes, () => [migration('0001-a.cjs')], migrate(true)));
    expect(ran).toEqual(['down 0001-a.cjs', 'db:migrate']);
    expect(error).toMatchObject({ message: 'db:migrate broke' });
  });

  it('the test, a down of its cleanup and db:migrate fail: the first error stays first and is the cause, none is lost', async () => {
    const first = new Error('expected 1 to be 2');
    const error = await failure(() => restoring(SLOT, () => Promise.reject(first), () => [migration('0001-a.cjs', true)], migrate(true)));
    expect(ran).toEqual(['down 0001-a.cjs', 'db:migrate']);
    if (!(error instanceof AggregateError)) throw new Error(`not an AggregateError: ${String(error)}`);
    expect(error.cause).toBe(first);
    expect(error.errors[0]).toBe(first);
    expect(error.errors.map(messageOf)).toEqual([
      'expected 1 to be 2',
      'dozor_t000: the down of 0001-a.cjs in the cleanup of the step test failed',
      'db:migrate broke',
    ]);
    expect(error.errors[1]).toMatchObject({ cause: { message: 'down of 0001-a.cjs broke' } });
    expect(error.message).toBe('dozor_t000: 3 failures, the first: expected 1 to be 2');
  });
});

describe('both slots', () => {
  it('have the same catalog', async () => {
    const [first, second] = await Promise.all(DATABASES.map((database) => dump(database)));
    expect(first).toEqual(second);
  });
});

describe('a failed migration', () => {
  const broken = { table: 'CREATE TABLE public.half (id uuid); GRANT SELECT ON public.half TO dozor_app' };

  it('leaves nothing half done', async () => {
    const before = await dump();
    const { up } = named({ up: [broken.table, 'ALTER TABLE public.users ADD COLUMN extra text', 'SELECT 1 / 0'], down: [] });
    await expect(up(queryInterface())).rejects.toThrow(/nothing was changed \(SQLSTATE 22012\)/);
    expect(await dump()).toEqual(before);
  });

  it.each(migrationFiles())('%s failing at its last statement leaves nothing', async (file) => {
    rollbackSlot(MAIN);
    const files = migrationFiles();
    const left: Applied[] = [];
    await restoring(MAIN, async () => {
      for (const earlier of files.slice(0, files.indexOf(file))) {
        const migration = testMigration(earlier);
        await migration.up(queryInterface());
        left.push({ file: earlier, down: () => migration.down(queryInterface()) });
      }
      const before = await dump();
      const { up } = testMigration(file, { up: [...stepsOf(file).up, 'SELECT 1 / 0'], down: [] });
      await expect(up(queryInterface())).rejects.toThrow(/22012/);
      expect(await dump()).toEqual(before);
    }, () => left, () => { cliOk(MAIN, 'db:migrate'); });
  });

  it('a failing down leaves everything', async () => {
    const before = await dump();
    const last = migrationFiles().at(-1) ?? '';
    const { down } = frame.migration(last, { up: [], down: [...stepsOf(last).down, 'SELECT 1 / 0'] });
    await expect(down(queryInterface())).rejects.toThrow(/22012/);
    expect(await dump()).toEqual(before);
  });

  it('reports names and codes, no values', async () => {
    const value = 'very-private-value';
    for (const sql of [`SELECT '${value}'::uuid`, `SELECT '${value}'::int`, `DO $$ BEGIN RAISE EXCEPTION '${value}'; END $$`]) {
      const error = await failure(() => named({ up: [sql], down: [] }).up(queryInterface()));
      expect(error).toBeInstanceOf(Error);
      expect(`${String(error)}${JSON.stringify(error, Object.getOwnPropertyNames(error))}`).not.toContain(value);
      expect(error).not.toHaveProperty('cause');
    }
    await expect(named({ up: ['SELEC 1'], down: [] }).up(queryInterface())).rejects.toThrow(/42601.*syntax error/);
  });

  it('a programming error of a step keeps its message and its place', async () => {
    const broken = named({ up: [() => Promise.reject(new TypeError('x is not a function'))], down: [] });
    const error = await failure(() => broken.up(queryInterface()));
    expect(String(error)).toMatch(/nothing was changed: TypeError: x is not a function/);
    expect((error as Error).stack).toContain('migrations.integration.ts');
  });

  it('an unreachable server is an error without its address', async () => {
    const sequelize = new Sequelize({ dialect: 'postgres', dialectModule: pg, host: '127.0.0.1', port: 1, username: 'dozor_owner', password: 'x', database: 'd', logging: false });
    const error = await failure(() => named({ up: [], down: [] }).up(sequelize.getQueryInterface()));
    expect(String(error)).toMatch(/nothing was changed/);
    expect(`${String(error)}${JSON.stringify(error, Object.getOwnPropertyNames(error))}`).not.toMatch(/127\.0\.0\.1|dozor_owner/);
  });
});

describe('who and when', () => {
  it.each(['dozor_app', 'dozor_system'] as const)('%s cannot run a migration', async (role) => {
    const before = await dump();
    const { up } = named({ up: ['SELECT 1'], down: [] });
    await expect(up(queryInterface(role))).rejects.toThrow(/as dozor_owner only/);
    expect(await dump()).toEqual(before);
  });

  it('a migration runs once: two runs at the same time, the second waits and is refused', async () => {
    const before = await dump();
    // A pure data migration: nothing in it fails the second time by itself.
    const twice = named({ up: ['CREATE TABLE IF NOT EXISTS public.counted (n int)', 'INSERT INTO public.counted VALUES (1)', 'SELECT pg_sleep(0.5)'], down: ['DROP TABLE public.counted'] });
    const started = Date.now();
    const results = await Promise.allSettled([twice.up(queryInterface()), twice.up(queryInterface())]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : '')).join('')).toMatch(/9999-test is already applied/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    await withClient('dozor_owner', async (owner) => expect((await owner.query('SELECT n FROM public.counted')).rows).toEqual([{ n: 1 }]));
    await twice.down(queryInterface());
    expect(await dump()).toEqual(before);
  });

  it('a crash between the commit and the list of sequelize-cli does not run it again, through the real command', async () => {
    const last = migrationFiles().at(-1) ?? '';
    const before = await dump();
    await withClient('dozor_owner', (owner) => owner.query('DELETE FROM "SequelizeMeta" WHERE name = $1', [last]));
    const again = cli(MAIN, 'db:migrate');
    expect(again.status).not.toBe(0);
    expect(again.output).toMatch(/is already applied, see "A migration that is applied but not listed"/);
    expect(await dump()).toEqual(before);
    await withClient('dozor_owner', (owner) => owner.query('INSERT INTO "SequelizeMeta" VALUES ($1)', [last]));
    expect(cli(MAIN, 'db:migrate').status).toBe(0);
  });

  it('a migration that is not applied cannot be taken back, also not twice', async () => {
    const once = named({ up: ['SELECT 1'], down: ['SELECT 1'] });
    await expect(once.down(queryInterface())).rejects.toThrow(/9999-test is not applied/);
    await once.up(queryInterface());
    await once.down(queryInterface());
    await expect(once.down(queryInterface())).rejects.toThrow(/9999-test is not applied/);
  });

  it('a failed migration leaves no mark', async () => {
    const list: Steps = { up: ['SELECT 1 / 0'], down: [] };
    await expect(named(list).up(queryInterface())).rejects.toThrow(/22012/);
    list.up = ['SELECT 1'];
    await named(list).up(queryInterface());
  });

  it.each(["9999-test'; DROP TABLE users; --.cjs", 'test.cjs', '99-x.cjs', '9999_x.cjs', '9999-X.cjs', ''])('the name %j is refused', (name) => {
    expect(() => frame.migration(name, { up: [], down: [] })).toThrow(/invalid migration name/);
  });

  it('waits for the advisory lock of another session', async () => {
    await withClient('dozor_owner', async (holder) => {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(${frame.LOCK_KEY})`);
      let done = false;
      const run = named({ up: ['SELECT 1'], down: [] }).up(queryInterface()).then(() => {
        done = true;
      });
      await holder.query('SELECT pg_sleep(0.5)');
      expect(done).toBe(false);
      await holder.query('ROLLBACK');
      await run;
      expect(done).toBe(true);
    });
  });
});

describe('backfills under FORCE ROW LEVEL SECURITY', () => {
  const org = '0190c000-0000-7000-8000-000000000001';
  const forced = (): Promise<string[]> =>
    withClient('dozor_owner', async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity AND NOT relforcerowsecurity`,
      );
      return rows.map((row) => row.name);
    });
  const nameOf = (): Promise<unknown> =>
    withClient('dozor_app', (client) =>
      asContext(client, { 'app.org_id': org }, async () => (await client.query<{ name: string }>('SELECT name FROM orgs')).rows[0]?.name),
    );

  beforeAll(async () => {
    await withClient('dozor_app', async (client) => {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
      await client.query(`INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, 'before', 'backfill-demo', 'eu', 'UTC')`, [org]);
      await client.query('COMMIT');
    });
  });
  afterAll(async () => {
    const qi = queryInterface();
    await named({ up: [(q) => frame.withoutForce(q, ['orgs'], (run) => run(`DELETE FROM public.orgs WHERE id = '${org}'`))], down: [] })
      .up(qi);
    for (const sequelize of opened.splice(0)) await sequelize.close();
  });

  it.each([
    `UPDATE public.orgs SET name = 'lost'`,
    `DELETE FROM public.orgs`,
    `SELECT 1 FROM public.orgs`,
    `INSERT INTO public.orgs (id, name, slug, region, timezone) SELECT id, name, slug || 'x', region, timezone FROM public.orgs`,
  ])('without the helper it is an error, not an empty result: %s', async (sql) => {
    const { up } = named({ up: [`SELECT set_config('app.org_id', '${org}', true)`, sql], down: [] });
    await expect(up(queryInterface())).rejects.toThrow(/42501.*row-level security/);
    expect(await nameOf()).toBe('before');
  });

  describe('constraints over filled tables', () => {
    const rls = (table: string): string => `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`;
    const fill = named({
      up: [
        'CREATE TABLE public.zz_parent (id int PRIMARY KEY); CREATE TABLE public.zz_child (parent int)',
        'INSERT INTO public.zz_parent VALUES (1); INSERT INTO public.zz_child VALUES (1), (2)',
        `${rls('zz_parent')}; ${rls('zz_child')}`,
      ],
      down: ['DROP TABLE public.zz_child, public.zz_parent'],
    }, '9998-fill');
    const add = (extra: string): string => `ALTER TABLE public.zz_child ADD CONSTRAINT zz_fk FOREIGN KEY (parent) REFERENCES public.zz_parent (id) ${extra}`;
    const tables = ['zz_child', 'zz_parent'];
    const run = (...up: Steps['up']): Promise<void> => named({ up, down: [] }).up(queryInterface());
    const helped = (sql: string) => (q: Run): Promise<void> => frame.withoutForce(q, tables, (inner) => inner(sql));
    const validated = (): Promise<unknown[]> =>
      withClient('dozor_owner', async (owner) => (await owner.query<{ v: unknown }>(`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'zz_fk'`)).rows.map((r) => r.v));

    beforeAll(async () => {
      await fill.up(queryInterface());
    });
    afterAll(async () => {
      await fill.down(queryInterface());
    });
    afterEach(async () => {
      await withClient('dozor_owner', (owner) => owner.query('ALTER TABLE public.zz_child DROP CONSTRAINT IF EXISTS zz_fk'));
    });

    it('ADD FOREIGN KEY over a row that violates it fails, without and with the helper', async () => {
      await expect(run(add(''))).rejects.toThrow(/42501/);
      expect(await validated()).toEqual([]);
      await expect(run(helped(add('')))).rejects.toThrow(/23503/);
      expect(await validated()).toEqual([]);
    });

    it('VALIDATE CONSTRAINT over a row that violates it fails, without and with the helper', async () => {
      await run(add('NOT VALID'));
      await forget();
      expect(await validated()).toEqual([false]);
      const validate = 'ALTER TABLE public.zz_child VALIDATE CONSTRAINT zz_fk';
      await expect(run(validate)).rejects.toThrow(/42501/);
      await expect(run(helped(validate))).rejects.toThrow(/23503/);
      expect(await validated()).toEqual([false]);
    });

    it('a correct constraint is added and validated with the helper', async () => {
      await run(helped('DELETE FROM public.zz_child WHERE parent = 2'));
      await forget();
      await run(helped(add('')));
      expect(await validated()).toEqual([true]);
      expect(await forced()).toEqual([]);
    });
  });

  it('with the helper it changes the rows of every company, and FORCE is back', async () => {
    const step = (q: Run): Promise<void> => frame.withoutForce(q, ['orgs'], (run) => run(`UPDATE public.orgs SET name = 'after' WHERE id = '${org}'`));
    await named({ up: [step], down: [] }).up(queryInterface());
    expect(await nameOf()).toBe('after');
    expect(await forced()).toEqual([]);
  });

  it('a failure inside rolls the data and FORCE back', async () => {
    const step = (q: Run): Promise<void> =>
      frame.withoutForce(q, ['orgs', 'checks'], async (run) => {
        await run(`UPDATE public.orgs SET name = 'broken'`);
        await run('SELECT 1 / 0');
      });
    await failure(() => named({ up: [step], down: [] }).up(queryInterface()));
    expect(await nameOf()).toBe('after');
    expect(await forced()).toEqual([]);
  });

  it('nobody sees the table without FORCE meanwhile: the app waits', async () => {
    let waited: Promise<unknown> = Promise.resolve();
    let seen = false;
    const step = (q: Run): Promise<void> =>
      frame.withoutForce(q, ['orgs'], async (run) => {
        waited = nameOf().then((name) => {
          seen = true;
          return name;
        });
        await run('SELECT pg_sleep(0.5)');
        expect(seen).toBe(false);
      });
    await named({ up: [step], down: [] }).up(queryInterface());
    expect(await waited).toBe('after');
  });

  it('a wrong or unprotected table name is refused', async () => {
    for (const table of ['"x"', 'orgs; DROP TABLE users', 'Orgs']) {
      await expect(named({ up: [(q) => frame.withoutForce(q, [table], () => Promise.resolve())], down: [] }).up(queryInterface())).rejects.toThrow(/invalid table name/);
    }
  });
});

describe('0003-94: outbox_pending_idx holds only what the notify poll of T-287 reads', () => {
  const FILE = '0003-94-outbox-pending-narrow.cjs';
  const KEY = 'CREATE INDEX outbox_pending_idx ON public.outbox USING btree (COALESCE(next_retry_at, due_at, created_at))';
  const NARROW = `${KEY} WHERE ((status = 'pending'::text) AND (kind <> 'realtime'::text))`;
  // The index of 0002-04, exactly.
  const WIDE = `${KEY} WHERE (status = 'pending'::text)`;
  const KIND = " AND kind <> 'realtime'";
  /**
   * The poll of the worker as it is in its source: a change of its predicate makes this red instead of testing a copy. The repository is
   * found through node_modules of the package: in the copy of extension.integration.ts (which has no apps/) that is a junction to the real one.
   */
  function notifyPoll(): string {
    const repository = path.resolve(realpathSync(path.join(PACKAGE, 'node_modules')), '..', '..', '..');
    const source = readFileSync(path.join(repository, 'apps', 'worker', 'src', 'notifier', 'core', 'rows.ts'), 'utf8');
    const sql = /export const POLL_SQL = `([^`]+)`;/.exec(source)?.[1];
    if (sql === undefined) throw new Error('POLL_SQL not found in apps/worker/src/notifier/core/rows.ts');
    return sql.replace(/\$\{ROW_COLUMNS\}/, 'id');
  }
  const POLL = notifyPoll();
  /** The poll of before T-287: the same statement without the kind. */
  const OLD_POLL = POLL.replace(KIND, '');
  const USES = /\b(?:using|Bitmap Index Scan on) outbox_pending_idx\b/;
  const migration = () => frame.migration(FILE, stepsOf(FILE));
  /** Every index of the outbox whose name starts like the pending index or its temporary names. */
  const pendingIndexes = (): Promise<{ name: string; def: string }[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ name: string; def: string }>(
          `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = 'public.outbox'::regclass AND c.relname LIKE 'outbox\\_pending%' ORDER BY 1`,
        )
      ).rows,
    );
  /** The plan of a poll as the relay (dozor_system) runs it, without sequential scans: an index is chosen whenever one can serve it. */
  const plan = (sql: string): Promise<string> =>
    withClient('dozor_system', async (relay) => {
      await relay.query('BEGIN');
      try {
        await relay.query('SET LOCAL enable_seqscan = off');
        const now = new Date();
        const { rows } = await relay.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, [now, now, 100]);
        return rows.map((row) => row['QUERY PLAN']).join('\n');
      } finally {
        await relay.query('ROLLBACK');
      }
    });
  /** Runs `work` with 0003-94 taken back, and applies it again whatever happens. */
  async function whileDown(work: () => Promise<void>): Promise<void> {
    const qi = queryInterface();
    await migration().down(qi);
    try {
      await work();
    } finally {
      await migration().up(qi);
    }
  }

  it('the poll of the worker says the predicate literally, the old one does not', () => {
    expect(POLL).toMatch(/\bWHERE status = 'pending' AND kind <> 'realtime'\s+AND \(/);
    expect(POLL).not.toContain('${');
    expect(OLD_POLL).not.toContain('realtime');
    expect(OLD_POLL).not.toBe(POLL);
  });

  it('after up the index is narrowed under its own name; no temporary index is left', async () => {
    expect(await pendingIndexes()).toEqual([{ name: 'outbox_pending_idx', def: NARROW }]);
  });

  it('the notify poll uses it; the poll of before T-287 cannot (deploy order: the worker first)', async () => {
    expect(await plan(POLL)).toMatch(USES);
    expect(await plan(OLD_POLL)).not.toMatch(/outbox_pending_idx/);
  });

  it('down restores the index of 0002-04 exactly, both polls use it, and up narrows it again', async () => {
    await whileDown(async () => {
      expect(await pendingIndexes()).toEqual([{ name: 'outbox_pending_idx', def: WIDE }]);
      expect(await plan(POLL)).toMatch(USES);
      expect(await plan(OLD_POLL)).toMatch(USES);
    });
    expect(await pendingIndexes()).toEqual([{ name: 'outbox_pending_idx', def: NARROW }]);
    expect(await applied()).toContain(FILE);
  });

  it('a leftover index under the temporary name of up fails it and changes nothing', async () => {
    await whileDown(async () => {
      const leftover = `CREATE INDEX outbox_pending_narrow_idx ON public.outbox (created_at)`;
      await withClient('dozor_owner', (owner) => owner.query(leftover));
      try {
        const before = await dump();
        await expect(migration().up(queryInterface())).rejects.toThrow(/42P07/);
        expect(await dump()).toEqual(before);
      } finally {
        await withClient('dozor_owner', (owner) => owner.query('DROP INDEX IF EXISTS public.outbox_pending_narrow_idx'));
      }
    });
    expect(await pendingIndexes()).toEqual([{ name: 'outbox_pending_idx', def: NARROW }]);
  });

  it('a leftover index under the temporary name of down fails it and changes nothing', async () => {
    await withClient('dozor_owner', (owner) => owner.query(`CREATE INDEX outbox_pending_wide_idx ON public.outbox (created_at)`));
    try {
      const before = await dump();
      await expect(migration().down(queryInterface())).rejects.toThrow(/42P07/);
      expect(await dump()).toEqual(before);
    } finally {
      await withClient('dozor_owner', (owner) => owner.query('DROP INDEX IF EXISTS public.outbox_pending_wide_idx'));
    }
    expect(await pendingIndexes()).toEqual([{ name: 'outbox_pending_idx', def: NARROW }]);
  });
});

describe('0003-98: the latency histograms of hours and days without the results that have no latency (T-323)', () => {
  const FILE = '0003-98-latency-histogram-nulls.cjs';
  const migration = () => testMigration(FILE);
  const org = '00000000-0000-4000-8000-000000000323';
  /**
   * One hour of one check in two environments: one has an answer at 5000 ms and 10 timeouts, the other 9 timeouts and a no_data row and
   * no answer at all. Written as the owner straight into the hypertable (it has no foreign key) and deleted afterwards: the slot stays empty.
   */
  async function withResults(work: () => Promise<void>): Promise<void> {
    await withClient('dozor_owner', (owner) =>
      owner.query(
        `INSERT INTO public.check_results (time, org_id, check_id, env_id, location, outcome, latency_ms)
         SELECT date_trunc('hour', now()) - interval '1 day' + make_interval(secs => n), $1, $1,
                CASE WHEN n < 11 THEN '00000000-0000-4000-8000-000000000001'::uuid ELSE '00000000-0000-4000-8000-000000000002'::uuid END,
                'fra', CASE WHEN n = 0 THEN 'ok' WHEN n = 20 THEN 'no_data' ELSE 'fail' END, CASE WHEN n = 0 THEN 5000 END
           FROM generate_series(0, 20) n`,
        [org],
      ),
    );
    try {
      await work();
    } finally {
      await withClient('dozor_owner', (owner) => owner.query('DELETE FROM public.check_results WHERE org_id = $1', [org]));
    }
  }
  /** Per aggregate: the rows of the test as [results, results with a latency, cells of the histogram] (real time: nothing is materialised). */
  const buckets = (): Promise<Record<string, number[][]>> =>
    withClient('dozor_owner', async (owner) => {
      const out: Record<string, number[][]> = {};
      for (const view of ['check_results_1h', 'uptime_daily']) {
        const { rows } = await owner.query<{ total: number; count: number; cells: number | null }>(
          `SELECT total::int AS total, latency_count::int AS count, (SELECT sum(c)::int FROM unnest(latency_histogram) c) AS cells
             FROM public.${view} WHERE org_id = $1 ORDER BY env_id`,
          [org],
        );
        out[view] = rows.map((r) => [r.total, r.count, r.cells ?? 0]);
      }
      return out;
    });
  const CLEAN = { check_results_1h: [[11, 1, 1], [10, 0, 0]], uptime_daily: [[11, 1, 1], [10, 0, 0]] };

  it('after up every histogram holds the answers only; down brings back the definition of 0002-01, which counts the timeouts; up again', async () => {
    await withResults(async () => {
      expect(await buckets()).toEqual(CLEAN);
      const qi = queryInterface();
      await migration().down(qi);
      try {
        // 0002-01: every result is in the histogram, also the 19 timeouts and the no_data row, wherever histogram() put them.
        expect(await buckets()).toEqual({ check_results_1h: [[11, 1, 11], [10, 0, 10]], uptime_daily: [[11, 1, 11], [10, 0, 10]] });
      } finally {
        await migration().up(qi);
      }
      expect(await buckets()).toEqual(CLEAN);
    });
    expect(await applied()).toContain(FILE);
  });

  it('the app reads the views by app.org_id again, with the histogram', async () => {
    const columns = await withClient('dozor_app', async (app) =>
      (
        await app.query<{ view: string; n: number }>(
          `SELECT table_name AS view, count(*)::int AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name IN ('check_results_1h_of_org', 'uptime_daily_of_org') AND column_name = 'latency_histogram'
            GROUP BY 1 ORDER BY 1`,
        )
      ).rows,
    );
    expect(columns).toEqual([{ view: 'check_results_1h_of_org', n: 1 }, { view: 'uptime_daily_of_org', n: 1 }]);
  });
});

/**
 * Statements of the owner on tables with FORCE ROW LEVEL SECURITY, through the frame's withoutForce in one transaction. Plain, the owner
 * sees no row of such a table (every policy is TO dozor_app): a SELECT returns nothing and a DELETE deletes nothing, silently.
 */
async function asOwnerWithoutForce(tables: string[], statements: readonly string[]): Promise<void> {
  await withClient('dozor_owner', async (owner) => {
    const q: Run = async (sql) => {
      const result = await owner.query(sql);
      return [result.rows as Record<string, unknown>[], result];
    };
    await owner.query('BEGIN');
    try {
      await frame.withoutForce(q, tables, async (run) => {
        for (const sql of statements) await run(sql);
      });
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
  });
}

describe('0004-03: the outbox kind invite_email (T-251)', () => {
  const FILE = '0004-03-outbox-invite-mail.cjs';
  const migration = () => frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000251';
  const letter = JSON.stringify({ v: 1, inviteId: '00000000-0000-4000-8000-0000000002a1', locale: 'ru', token: 'AQJrMQ==' });
  const scoped = async <T>(role: Role, work: (client: pg.Client) => Promise<T>): Promise<T> =>
    withClient(role, async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  /** The kinds of the outbox rows of the test company, in order, as the app reads them (the owner sees no row under FORCE). */
  const kinds = (): Promise<string[]> =>
    scoped('dozor_app', async (app) => (await app.query<{ kind: string }>('SELECT kind FROM public.outbox WHERE org_id = $1 ORDER BY id', [org])).rows.map((r) => r.kind));
  /** A company with one notify row and one invite letter, written by the app; deleted afterwards (the slot stays empty). */
  async function withRows(work: () => Promise<void>): Promise<void> {
    await scoped('dozor_app', async (app) => {
      await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-251', 'test-t251-outbox', 'ru', 'UTC')`, [org]);
      await app.query(`INSERT INTO public.outbox (org_id, kind, payload) VALUES ($1, 'notify', '{"x": 1}'), ($1, 'invite_email', $2)`, [org, letter]);
    });
    try {
      await work();
    } finally {
      // the outbox rows go with the cascade of the company
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
    }
  }
  const insertLetter = (): Promise<string | null> =>
    scoped('dozor_app', (app) => app.query(`INSERT INTO public.outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2)`, [org, letter])).then(
      () => null,
      (error: unknown) => String(Reflect.get(error as object, 'code')),
    );

  it('down deletes the invite letters only and refuses the kind again; up takes it again', async () => {
    // the later migrations are taken back first (0004-20 changes outbox_kind_check again; T-458): the slot ends as it was
    const whole = await catalog();
    await withRows(async () => {
      expect(await kinds()).toEqual(['notify', 'invite_email']);
      const qi = queryInterface();
      await withLaterTakenBack(FILE, qi, async () => {
        await migration().down(qi);
        try {
          expect(await kinds()).toEqual(['notify']);
          expect(await insertLetter()).toBe('23514');
        } finally {
          await migration().up(qi);
        }
        expect(await insertLetter()).toBeNull();
      });
      expect(await kinds()).toEqual(['notify', 'invite_email']);
    });
    expect(await catalog()).toEqual(whole);
    // the company and its rows are gone again
    expect(await kinds()).toEqual([]);
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-06: dozor_system deletes expired idempotency keys only (T-358)', () => {
  const FILE = '0004-06-idempotency-janitor.cjs';
  const migration = () => frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000358';
  const user = '00000000-0000-4000-8000-0000000003a8';
  const actor = '00000000-0000-4000-8000-0000000003b8';
  /** Runs `work` in one transaction of `role` with the company and the person of the test as context. */
  const scoped = async <T>(role: Role, work: (client: pg.Client) => Promise<T>): Promise<T> =>
    withClient(role, async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)`, [org, user]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  const code = (promise: Promise<unknown>): Promise<string | null> =>
    promise.then(
      () => null,
      (error: unknown) => String(Reflect.get(error as object, 'code')),
    );
  /** One company key and one account key per name, expired a day ago or live for a day, written by the app. */
  async function withKeys(work: () => Promise<void>): Promise<void> {
    await scoped('dozor_app', async (app) => {
      await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-358', 'test-t358-keys', 'ru', 'UTC')`, [org]);
      await app.query(`INSERT INTO public.users (id, email, locale, timezone) VALUES ($1, 't358@example.invalid', 'ru', 'UTC')`, [user]);
      for (const [name, offset] of [['expired', '-1 day'], ['live', '1 day']] as const) {
        const hash = `sha256('${name}'::bytea)`;
        await app.query(
          `INSERT INTO public.idempotency_keys (org_id, actor_type, actor_id, key_hash, endpoint, request_hash, expires_at)
           VALUES ($1, 'user', $2, ${hash}, 'test', ${hash}, now() + interval '${offset}')`,
          [org, actor],
        );
        await app.query(
          `INSERT INTO public.account_idempotency_keys (user_id, key_hash, endpoint, request_hash, expires_at)
           VALUES ($1, ${hash}, 'test', ${hash}, now() + interval '${offset}')`,
          [user],
        );
      }
    });
    try {
      await work();
    } finally {
      // the slot stays empty; the keys go with the cascades
      await asOwnerWithoutForce(['orgs', 'users'], [`DELETE FROM public.orgs WHERE id = '${org}'`, `DELETE FROM public.users WHERE id = '${user}'`]);
    }
  }
  /** What dozor_system gets for a DELETE of the key `name` of each table, in one transaction rolled back (the key stays). */
  const systemDelete = (name: string): Promise<(string | number | null)[]> =>
    withClient('dozor_system', async (system) => {
      const out: (string | number | null)[] = [];
      for (const table of ['idempotency_keys', 'account_idempotency_keys']) {
        await system.query('BEGIN');
        const result = await system.query(`DELETE FROM public.${table} WHERE key_hash = sha256($1::bytea)`, [name]).then(
          (r) => r.rowCount,
          (error: unknown) => String(Reflect.get(error as object, 'code')),
        );
        await system.query('ROLLBACK');
        out.push(result);
      }
      return out;
    });

  it('up: dozor_system deletes an expired key and is refused a live one; down takes every right back; up gives them again', async () => {
    await withKeys(async () => {
      expect(await systemDelete('expired')).toEqual([1, 1]);
      expect(await systemDelete('live')).toEqual(['42501', '42501']);
      // only the key and its expiry can be read
      expect(await code(withClient('dozor_system', (s) => s.query('SELECT response_body FROM public.idempotency_keys')))).toBe('42501');
      const qi = queryInterface();
      await migration().down(qi);
      try {
        expect(await systemDelete('expired')).toEqual(['42501', '42501']);
        expect(await code(withClient('dozor_system', (s) => s.query('SELECT expires_at FROM public.idempotency_keys')))).toBe('42501');
      } finally {
        await migration().up(qi);
      }
      expect(await systemDelete('expired')).toEqual([1, 1]);
      expect(await systemDelete('live')).toEqual(['42501', '42501']);
      // the app still gives up a live key of its own (IdempotentCall.abandon), the trigger does not stop it
      expect(await scoped('dozor_app', async (app) => (await app.query(`DELETE FROM public.idempotency_keys WHERE org_id = $1`, [org])).rowCount)).toBe(2);
    });
    // the company, the person and the account keys are gone again
    const left = 'SELECT (SELECT count(*) FROM public.orgs WHERE id = $1)::int + (SELECT count(*) FROM public.account_idempotency_keys WHERE user_id = $2)::int AS n';
    expect(await scoped('dozor_app', async (app) => (await app.query<{ n: number }>(left, [org, user])).rows[0]?.n)).toBe(0);
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-07 and 0004-08: indexes of the service history reads (T-349)', () => {
  /** 0004-07: incidents and maintenance windows; 0004-08: the deleted checks of the audit log, alone (no lock of another table). */
  const FILES = { incidents: '0004-07-history-indexes.cjs', audit: '0004-08-history-deleted-checks-idx.cjs' } as const;
  const migration = (file: string) => frame.migration(file, stepsOf(file));
  const org = '00000000-0000-4000-8000-000000000349';
  const envs = ['00000000-0000-4000-8000-0000000003e1', '00000000-0000-4000-8000-0000000003e2'];
  /** The services of the test company: 50, `00000000-0000-4000-8349-000000000001` and on. */
  const service = (n: number): string => `00000000-0000-4000-8349-${String(n).padStart(12, '0')}`;
  const SERVICE_SQL = (n: string): string => `('00000000-0000-4000-8349-' || lpad((${n})::text, 12, '0'))::uuid`;
  const NAMES = ['audit_log_check_deleted_idx', 'incidents_root_service_idx', 'maintenance_windows_starts_idx'];
  const INDEXES = [
    "CREATE INDEX audit_log_check_deleted_idx ON public.audit_log USING btree (org_id, at, id) WHERE ((object_type = 'check'::text) AND " +
      "((diff -> 'after'::text) IS NULL) AND (jsonb_typeof((diff -> 'before'::text)) = 'object'::text) AND (object_id IS NOT NULL))",
    'CREATE INDEX incidents_root_service_idx ON public.incidents USING btree (org_id, root_service_id, started_at DESC, id DESC)',
    'CREATE INDEX maintenance_windows_starts_idx ON public.maintenance_windows USING btree (org_id, starts_at DESC, id DESC)',
  ];
  const indexes = (): Promise<string[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ def: string }>(
          `SELECT pg_get_indexdef(c.oid) AS def FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = ANY ($1::text[]) ORDER BY c.relname`,
          [NAMES],
        )
      ).rows.map((row) => row.def),
    );

  /**
   * The three statements of GET /services/{id}/history as they are in the source of the API (a change of them makes this red instead of
   * testing a copy), on the first page (no cursor: `${page}` is TRUE) and with the limit as the last parameter.
   */
  function historyStatements(): { incidents: string; maintenance: string; gone: string } {
    const repository = path.resolve(realpathSync(path.join(PACKAGE, 'node_modules')), '..', '..', '..');
    const source = readFileSync(path.join(repository, 'apps', 'api', 'src', 'modules', 'services', 'history.ts'), 'utf8');
    const statements = [...source.matchAll(/`(SELECT [^`]+)`/g)].map((match) => match[1] ?? '');
    const one = (marker: string, parameters: number): string => {
      const found = statements.filter((sql) => sql.includes(marker));
      if (found.length !== 1) throw new Error(`apps/api/src/modules/services/history.ts: ${String(found.length)} statements with ${marker}`);
      const sql = (found[0] ?? '').replace('${page}', 'TRUE').replace('$${String(params.length)}', `$${String(parameters)}`);
      if (sql.includes('${')) throw new Error(`a part of the statement with ${marker} is not known here: ${sql}`);
      return sql;
    };
    return {
      incidents: one('FROM public.incidents', 6),
      maintenance: one('FROM public.maintenance_windows', 5),
      gone: one("diff->'before'->>'service_id'", 4),
    };
  }
  const SQL = historyStatements();
  /** The parameters of the API, for service 7 (incidents, windows) and 10 (deleted checks), over the default window of 91 days. */
  const window = (): [Date, Date] => [new Date(Date.now() - 91 * 86_400_000), new Date()];
  const read = (): Record<keyof typeof SQL, unknown[]> => {
    const [from, to] = window();
    return {
      incidents: [org, service(7), envs, from, to, 51],
      maintenance: [org, service(7), from, to, 51],
      gone: [org, from, service(10), 5000],
    };
  };
  /** The plans of the three statements as the API runs them: dozor_app in the scope of the company, under row level security. */
  const plans = (): Promise<Record<keyof typeof SQL, string>> =>
    withClient('dozor_app', async (app) => {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const params = read();
        const out = { incidents: '', maintenance: '', gone: '' };
        for (const name of ['incidents', 'maintenance', 'gone'] as const) {
          const { rows } = await app.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${SQL[name]}`, params[name]);
          out[name] = rows.map((row) => row['QUERY PLAN']).join('\n');
        }
        return out;
      } finally {
        await app.query('ROLLBACK');
      }
    });
  /**
   * A company with 2 environments, 50 services, 20000 incidents, 2000 maintenance windows naming 2 services each and 10000 entries of the
   * audit log (a third of checks, one in twenty a deletion of a check), spread over 393 days; analysed, so the planner chooses by real
   * counts. Deleted afterwards and analysed again: the slot stays empty.
   */
  async function withRows(work: () => Promise<void>): Promise<void> {
    await withClient('dozor_app', async (app) => {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-349', 'test-t349-history', 'ru', 'UTC')`, [org]);
        await app.query(`INSERT INTO public.environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, 'Prod', 'prod', true), ($1, $3, 'Dev', 'dev', false)`, [
          org,
          ...envs,
        ]);
        await app.query(`INSERT INTO public.services (org_id, id, name, type) SELECT $1, ${SERVICE_SQL('n')}, 'svc-' || n, 'http' FROM generate_series(1, 50) n`, [org]);
        await app.query(
          `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_service_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
           SELECT $1, gen_random_uuid(), n, 'check', CASE WHEN n % 2 = 0 THEN $2::uuid ELSE $3::uuid END, ${SERVICE_SQL('1 + n % 50')}, 'critical', 'resolved',
                  'INC ' || n, now() - make_interval(secs => n * 1700), now() - make_interval(secs => n * 1700 - 60), '{}'::jsonb
             FROM generate_series(1, 20000) n`,
          [org, ...envs],
        );
        await app.query(
          `INSERT INTO public.maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts)
           SELECT $1, gen_random_uuid(), 'works ' || n, now() - make_interval(secs => n * 17000), now() - make_interval(secs => n * 17000 - 1200),
                  ARRAY[${SERVICE_SQL('1 + n % 50')}, ${SERVICE_SQL('1 + (n + 7) % 50')}], '', true
             FROM generate_series(1, 2000) n`,
          [org],
        );
        await app.query('COMMIT');
      } catch (error) {
        await app.query('ROLLBACK');
        throw error;
      }
    });
    try {
      // The app cannot write `at` (the time of the database): the owner spreads the entries over the days, without FORCE for a moment.
      await asOwnerWithoutForce(
        ['audit_log'],
        [
          `INSERT INTO public.audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, diff, source, at)
           SELECT '${org}', gen_random_uuid(), 'user', '00000000-0000-4000-8000-0000000003a9', 'test', CASE WHEN n % 3 = 0 OR n % 20 = 0 THEN 'check' ELSE 'service' END,
                  gen_random_uuid()::text,
                  CASE WHEN n % 20 = 0 THEN jsonb_build_object('before', jsonb_build_object('service_id', ${SERVICE_SQL('1 + (n / 20) % 50')}, 'kind', 'http', 'env_ids', NULL))
                       ELSE jsonb_build_object('before', jsonb_build_object('interval', 60), 'after', jsonb_build_object('interval', 30)) END,
                  'web', now() - make_interval(secs => n * 3400)
             FROM generate_series(1, 10000) n`,
        ],
      );
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.incidents, public.maintenance_windows, public.audit_log'));
      await work();
    } finally {
      // every row of the test goes with the cascade of the company
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.incidents, public.maintenance_windows, public.audit_log'));
    }
  }
  /** Each statement reads its own index by an index condition on its key, in the order of the statement (no Sort above it). */
  function expectServed(plan: Record<keyof typeof SQL, string>): void {
    expect(plan.incidents).toMatch(/Index Scan using incidents_root_service_idx on incidents\s.*\n\s+Index Cond: \(\(org_id = .*\) AND \(root_service_id = /);
    expect(plan.maintenance).toMatch(/Index Scan using maintenance_windows_starts_idx on maintenance_windows\s.*\n\s+Index Cond: \(\(org_id = .*\) AND \(starts_at >= /);
    expect(plan.gone).toMatch(/Index Scan using audit_log_check_deleted_idx on audit_log\s.*\n\s+Index Cond: \(\(org_id = .*\) AND \(at >= /);
    for (const text of Object.values(plan)) expect(text).not.toMatch(/\bSort\b/);
  }

  it('the statements of the API say what the indexes need: the keys, and the predicate of the deletions literally', () => {
    expect(SQL.incidents).toMatch(/WHERE org_id = \$1 AND root_service_id = \$2 AND .* started_at >= \$4 AND started_at < \$5 AND TRUE\s+ORDER BY started_at DESC, id DESC LIMIT \$6$/);
    expect(SQL.maintenance).toMatch(/WHERE org_id = \$1 AND .* starts_at >= \$3 AND starts_at < \$4 AND TRUE\s+ORDER BY starts_at DESC, id DESC LIMIT \$5$/);
    for (const part of ["object_type = 'check'", "diff->'after' IS NULL", "jsonb_typeof(diff->'before') = 'object'", 'object_id IS NOT NULL', 'at >= $2']) {
      expect(SQL.gone).toContain(part);
    }
    expect(SQL.gone).toMatch(/ORDER BY at ASC, id ASC LIMIT \$4$/);
  });

  it('after up the three indexes are there as written', async () => {
    expect(await indexes()).toEqual(INDEXES);
  });

  it('the build of the audit log locks no other table: 0004-08 names audit_log only, 0004-07 never names it', () => {
    const tables = (file: string): string[] => [...new Set([...JSON.stringify(stepsOf(file)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables(FILES.audit)).toEqual(['audit_log', 'audit_log_check_deleted_idx']);
    expect(tables(FILES.incidents)).toEqual(['incidents', 'incidents_root_service_idx', 'maintenance_windows', 'maintenance_windows_starts_idx']);
  });

  it('on a company with data the history statements read them; each down takes its own away; up again', async () => {
    await withRows(async () => {
      expectServed(await plans());
      const qi = queryInterface();
      await migration(FILES.audit).down(qi);
      try {
        expect(await indexes()).toEqual(INDEXES.slice(1));
        const withoutAudit = await plans();
        expect(withoutAudit.gone).not.toMatch(/_check_deleted_idx/);
        expect(withoutAudit.incidents).toMatch(/Index Scan using incidents_root_service_idx/);
        expect(withoutAudit.maintenance).toMatch(/Index Scan using maintenance_windows_starts_idx/);
        await migration(FILES.incidents).down(qi);
        try {
          expect(await indexes()).toEqual([]);
          const without = await plans();
          for (const text of Object.values(without)) expect(text).not.toMatch(/_root_service_idx|_starts_idx|_check_deleted_idx/);
          // without them no index holds the order of the incidents of a service: they are sorted after a walk of the company's window
          expect(without.incidents).toMatch(/\bSort\b/);
        } finally {
          await migration(FILES.incidents).up(qi);
        }
        expect(await indexes()).toEqual(INDEXES.slice(1));
      } finally {
        await migration(FILES.audit).up(qi);
      }
      expect(await indexes()).toEqual(INDEXES);
      expectServed(await plans());
    });
    expect(await applied()).toEqual(expect.arrayContaining([FILES.incidents, FILES.audit]));
  });
});

describe('0004-09: the index of the alerts of an analytics period (T-186)', () => {
  const FILE = '0004-09-incident-alerts-first-idx.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000186';
  const envs = ['00000000-0000-4000-8000-0000000001e1', '00000000-0000-4000-8000-0000000001e2'];
  const INDEX = 'CREATE INDEX incident_alerts_first_at_idx ON public.incident_alerts USING btree (org_id, first_at, incident_id, check_id)';
  const index = (): Promise<string[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ def: string }>(
          `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indrelid = 'public.incident_alerts'::regclass AND NOT i.indisprimary`,
        )
      ).rows.map((row) => row.def),
    );

  /**
   * The statement of `alerts` as it is in the source of the API (a change of it makes this red instead of testing a copy), once for a
   * caller that sees every environment and once for one limited to some, with the parts the store adds in the place of `${env}`.
   */
  function alertStatements(): { all: string; limited: string } {
    const repository = path.resolve(realpathSync(path.join(PACKAGE, 'node_modules')), '..', '..', '..');
    const source = readFileSync(path.join(repository, 'apps', 'api', 'src', 'modules', 'analytics', 'store.ts'), 'utf8');
    const file = 'apps/api/src/modules/analytics/store.ts';
    const found = [...source.matchAll(/`(SELECT [^`]+)`/g)].map((match) => match[1] ?? '').filter((sql) => sql.includes('FROM incident_alerts'));
    if (found.length !== 1) throw new Error(`${file}: ${String(found.length)} statements reading incident_alerts`);
    const notArchived = /export const NOT_ARCHIVED = '([^'`$]+)';/.exec(source)?.[1];
    const limitedEnv = /env: `( AND i\.env_id = ANY \(\$\$\{values\.length\}::uuid\[\]\))\$\{NOT_ARCHIVED\}`/.exec(source)?.[1];
    if (notArchived === undefined || limitedEnv === undefined) throw new Error(`${file}: the environment parts of the statements are not known here`);
    const sql = found[0] ?? '';
    const all = sql.replace('${env}', notArchived);
    const limited = sql.replace('${env}', `${limitedEnv.replace('$${values.length}', '$5')}${notArchived}`);
    for (const text of [all, limited]) if (text.includes('${')) throw new Error(`a part of the statement is not known here: ${text}`);
    return { all, limited };
  }
  const SQL = alertStatements();
  /** The plans of both statements as the API runs them: dozor_app in the scope of the company, under row level security, over 30 days. */
  const plans = (): Promise<Record<keyof typeof SQL, string>> =>
    withClient('dozor_app', async (app) => {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const from = new Date(Date.now() - 30 * 86_400_000);
        const to = new Date();
        // MAX_ROWS + 1 of apps/api/src/modules/analytics/module.ts
        const limit = 100_001;
        const params = { all: [org, from, to, limit], limited: [org, from, to, limit, [envs[0]]] };
        const out = { all: '', limited: '' };
        for (const name of ['all', 'limited'] as const) {
          const { rows } = await app.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${SQL[name]}`, params[name]);
          out[name] = rows.map((row) => row['QUERY PLAN']).join('\n');
        }
        return out;
      } finally {
        await app.query('ROLLBACK');
      }
    });
  /**
   * A company with 2 environments and 20000 incidents of 2 alerts each, spread over 393 days; analysed, so the planner chooses by real
   * counts. Deleted afterwards and analysed again: the slot stays empty.
   */
  async function withRows(work: () => Promise<void>): Promise<void> {
    await withClient('dozor_app', async (app) => {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-186', 'test-t186-analytics', 'ru', 'UTC')`, [org]);
        await app.query(`INSERT INTO public.environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, 'Prod', 'prod', true), ($1, $3, 'Dev', 'dev', false)`, [
          org,
          ...envs,
        ]);
        await app.query(
          `INSERT INTO public.incidents (org_id, id, number, kind, env_id, severity, status, title, started_at, resolved_at, escalation_policy_snapshot)
           SELECT $1, gen_random_uuid(), n, 'check', CASE WHEN n % 2 = 0 THEN $2::uuid ELSE $3::uuid END, 'critical', 'resolved',
                  'INC ' || n, now() - make_interval(secs => n * 1700), now() - make_interval(secs => n * 1700 - 60), '{}'::jsonb
             FROM generate_series(1, 20000) n`,
          [org, ...envs],
        );
        await app.query(
          `INSERT INTO public.incident_alerts (org_id, incident_id, check_id, first_at, last_at, count, wake)
           SELECT i.org_id, i.id, gen_random_uuid(), i.started_at + make_interval(secs => k), i.started_at + make_interval(secs => k + 30), 1, 'done'
             FROM public.incidents i, generate_series(0, 1) k WHERE i.org_id = $1`,
          [org],
        );
        await app.query('COMMIT');
      } catch (error) {
        await app.query('ROLLBACK');
        throw error;
      }
    });
    try {
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.incidents, public.incident_alerts, public.environments'));
      await work();
    } finally {
      // every row of the test goes with the cascade of the company
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.incidents, public.incident_alerts, public.environments'));
    }
  }
  /**
   * The alerts are one range of the index, by an index condition on org_id and first_at, and the only read of incident_alerts. Whether
   * the planner keeps the order of the index or hashes the few thousand alerts of a period and sorts them is its choice by cost.
   */
  function expectServed(plan: Record<keyof typeof SQL, string>): void {
    for (const text of Object.values(plan)) {
      expect(text).toMatch(/Index (Only )?Scan using incident_alerts_first_at_idx on incident_alerts a\s.*\n\s+Index Cond: \(\(org_id = .*\) AND \(first_at >= .*\) AND \(first_at < /);
      expect(text.match(/ on incident_alerts /g)).toHaveLength(1);
    }
  }

  it('the statement of the API says what the index needs: the company, the period of first_at and the order of the key', () => {
    for (const sql of Object.values(SQL)) {
      expect(sql).toMatch(/FROM incident_alerts AS a JOIN incidents AS i ON /);
      expect(sql).toMatch(/WHERE a\.org_id = \$1 AND a\.first_at >= \$2 AND a\.first_at < \$3 AND /);
      expect(sql).toMatch(/ORDER BY a\.first_at, a\.incident_id, a\.check_id LIMIT \$4$/);
    }
    expect(SQL.limited).toContain('AND i.env_id = ANY ($5::uuid[]) AND NOT EXISTS');
  });

  it('after up the index is there as written', async () => {
    expect(await index()).toEqual([INDEX]);
  });

  it('the build locks no other table: 0004-09 names incident_alerts only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['incident_alerts', 'incident_alerts_first_at_idx']);
  });

  it('on a company with data the analytics read the alerts of the period through it; down takes it away; up again', async () => {
    await withRows(async () => {
      expectServed(await plans());
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await index()).toEqual([]);
        const without = await plans();
        for (const text of Object.values(without)) {
          expect(text).not.toMatch(/incident_alerts_first_at_idx/);
          // without it no index bounds the period: every alert of the company is read and the period is a filter of each row
          expect(text).toMatch(/(Seq Scan on incident_alerts a|Index (Only )?Scan using incident_alerts_pkey on incident_alerts a)\s.*\n(\s+Index Cond: .*\n)?\s+Filter: .*first_at >= /);
        }
      } finally {
        await step.up(qi);
      }
      expect(await index()).toEqual([INDEX]);
      expectServed(await plans());
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-10: the index of heartbeat signals by event (T-192)', () => {
  const FILE = '0004-10-heartbeat-runs-event-idx.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const EVENT_IDX = 'heartbeat_runs_event_idx';
  const org = '00000000-0000-4000-8000-000000000192';
  const service = '00000000-0000-4000-8000-0000000001a1';
  /** Check n of the test company. 1..50: 4000 signals each; 51..54: the edges of the results (see withRows). */
  const check = (n: number): string => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
  const BEFORE = ['CREATE INDEX heartbeat_runs_check_idx ON public.heartbeat_runs USING btree (org_id, check_id, at DESC)'];
  const AFTER = [...BEFORE, 'CREATE INDEX heartbeat_runs_event_idx ON public.heartbeat_runs USING btree (org_id, check_id, event, at DESC)'].sort();
  const indexes = (): Promise<string[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ def: string }>(
          `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indrelid = 'public.heartbeat_runs'::regclass AND NOT i.indisprimary`,
        )
      ).rows
        .map((row) => row.def)
        .sort(),
    );

  /** The statements as they are in the source of the worker (a change of them makes this red instead of testing a copy). */
  function workerStatements(): { snapshot: string; prune: string } {
    const repository = path.resolve(realpathSync(path.join(PACKAGE, 'node_modules')), '..', '..', '..');
    const read = (file: string, name: string): string => {
      const source = readFileSync(path.join(repository, ...file.split('/')), 'utf8');
      const found = new RegExp(`export const ${name} = \`([^\`]+)\`;`).exec(source)?.[1];
      if (found === undefined || found.includes('${')) throw new Error(`${file}: ${name} is not one literal statement`);
      return found;
    };
    return {
      snapshot: read('apps/worker/src/checks/heartbeat/sweep.ts', 'SNAPSHOT_SQL'),
      prune: read('apps/worker/src/jobs/janitor/statements.ts', 'PRUNE_HEARTBEAT_RUNS_SQL'),
    };
  }
  const SQL = workerStatements();
  /**
   * What the snapshot has to return, written as the aggregate of the whole log (the first form of T-171): the newest signal of each
   * event since the creation of the check, and the first start after the newest ping, finish and fail, all cut to milliseconds.
   */
  const REFERENCE_SQL = `WITH c AS (
      SELECT config, date_trunc('milliseconds', created_at) AS since_at FROM checks WHERE org_id = $1 AND id = $2 AND kind = 'heartbeat'
    ), e AS (
      SELECT r.event, date_trunc('milliseconds', r.at) AS at FROM heartbeat_runs r, c WHERE r.org_id = $1 AND r.check_id = $2 AND r.at >= c.since_at
    ), l AS (
      SELECT max(at) FILTER (WHERE event = 'ping') AS last_ping, max(at) FILTER (WHERE event = 'start') AS last_start,
             max(at) FILTER (WHERE event = 'finish') AS last_finish, max(at) FILTER (WHERE event = 'fail') AS last_fail FROM e
    )
    SELECT c.config, c.since_at, l.last_ping, l.last_start, l.last_finish, l.last_fail,
           (SELECT min(e.at) FROM e WHERE e.event = 'start'
               AND e.at > coalesce(greatest(l.last_ping, l.last_finish, l.last_fail), '-infinity'::timestamptz)) AS first_start
      FROM c CROSS JOIN l`;

  /** As the worker runs them: dozor_app in the scope of the company, under row level security, in a transaction rolled back. */
  const asApp = <T>(work: (app: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_app', async (app) => {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        return await work(app);
      } finally {
        await app.query('ROLLBACK');
      }
    });
  const explain = async (app: pg.Client, sql: string, values: unknown[]): Promise<string> =>
    (await app.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, values)).rows.map((row) => row['QUERY PLAN']).join('\n');
  /** The plans of the snapshot of a check with 4000 signals and of the prune of the company with a cutoff of 30 days. */
  const plans = (): Promise<{ snapshot: string; prune: string }> =>
    asApp(async (app) => ({
      snapshot: await explain(app, SQL.snapshot, [org, check(7)]),
      prune: await explain(app, SQL.prune, [org, new Date(Date.now() - 30 * 86_400_000), 500]),
    }));
  /** Every check's snapshot (without the clock) and, from the same transaction, the reference. */
  const results = (): Promise<{ snapshot: unknown[]; reference: unknown[] }> =>
    asApp(async (app) => {
      const snapshot: unknown[] = [];
      const reference: unknown[] = [];
      for (let n = 1; n <= 54; n += 1) {
        const row = (await app.query<Record<string, unknown>>(SQL.snapshot, [org, check(n)])).rows[0] ?? {};
        snapshot.push(Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'now_at')));
        reference.push((await app.query(REFERENCE_SQL, [org, check(n)])).rows[0]);
      }
      return { snapshot, reference };
    });

  /** One read of heartbeat_runs in a plan: the index it goes through (null: none) and its conditions. */
  interface Read {
    readonly index: string | null;
    readonly cond: string;
    readonly filter: string;
  }
  /**
   * The reads of heartbeat_runs of an EXPLAIN text: each scan node of the table with its Index Cond and Filter. A Bitmap Heap Scan reads
   * through the Bitmap Index Scan right under it (its Index Cond is the cond of the read).
   */
  function readsOf(plan: string): Read[] {
    const lines = plan.split('\n');
    const reads: Read[] = [];
    lines.forEach((line, i) => {
      const scan = /(Seq Scan|Index Only Scan Backward|Index Only Scan|Index Scan Backward|Index Scan|Bitmap Heap Scan)(?: using (\S+))? on heartbeat_runs \w+/.exec(line);
      if (scan === null) return;
      let index = scan[2] ?? null;
      const cond: string[] = [];
      const filter: string[] = [];
      for (const next of lines.slice(i + 1)) {
        const bitmap = /->\s+Bitmap Index Scan on (\S+)/.exec(next);
        if (bitmap !== null && scan[1] === 'Bitmap Heap Scan' && index === null) {
          index = bitmap[1] ?? null;
          continue;
        }
        if (next.includes('->')) break;
        const detail = /^\s*(Index Cond|Filter): (.*)$/.exec(next);
        if (detail?.[1] === 'Index Cond') cond.push(detail[2] ?? '');
        if (detail?.[1] === 'Filter') filter.push(detail[2] ?? '');
      }
      reads.push({ index, cond: cond.join(' '), filter: filter.join(' ') });
    });
    return reads;
  }
  /**
   * With the index: every read of the snapshot is one descent of it, the event and every bound of `at` an index condition, nothing left
   * to a filter (a bound demoted to a filter walks every start since the creation: the coalesce of T-171), each lookup once (l is
   * MATERIALIZED). The prune reads each newest signal, open_start and the newer signal of an end through it; only the walk of the old
   * signals (x), the test whether the check has any (y) and the rows it deletes (by the primary key) do not.
   */
  function expectServed(plan: { snapshot: string; prune: string }): void {
    const snapshot = readsOf(plan.snapshot);
    expect(snapshot.map((read) => read.index)).toEqual(Array.from({ length: 5 }, () => EVENT_IDX));
    for (const read of snapshot) {
      expect(read.cond).toMatch(/^\(\(org_id = .*\) AND \(check_id = .*\) AND \(event = '(ping|start|finish|fail)'::text\) AND \(at >= /);
      expect(read.filter).toBe('');
    }
    expect(snapshot.filter((read) => /AND \(at >= GREATEST\(\(GREATEST\(.*\) \+ '00:00:00\.001'::interval\), c\.since_at\)\)\)$/.test(read.cond))).toHaveLength(1);

    const prune = readsOf(plan.prune);
    const served = prune.filter((read) => read.index === EVENT_IDX);
    expect(served).toHaveLength(6);
    for (const read of served) {
      expect(read.cond).toMatch(/^\(\(org_id = \w+\.org_id\) AND \(check_id = \w+\.(id|check_id)\) AND \(event = /);
      expect(read.filter).toBe('');
    }
    expect(served.filter((read) => read.cond.includes("(event = 'start'::text) AND (at >= GREATEST("))).toHaveLength(1);
    expect(served.filter((read) => /\(event = x\.event\) AND \(at > x\.at\)\)$/.test(read.cond))).toHaveLength(1);
    // the other reads name no event: the walk of the old signals (x), the test for any (y), the rows deleted (by the primary key)
    for (const read of prune.filter((one) => one.index !== EVENT_IDX)) {
      expect(read.cond).not.toMatch(/event/);
      expect(read.filter).not.toMatch(/event = ANY|event = '(ping|finish|fail)'/);
    }
  }

  /**
   * A company with 54 heartbeat checks created 400 days ago, written as the owner (the app cannot set `at`): 1..50 with 4000 signals each
   * over 60 days (pings, start and finish in turn, a fail every 97th), analysed so the planner chooses by real counts; and the edges of the
   * results: 51 signals before and after its creation, 52 a job that only sends /start, 53 an end and starts in the same millisecond, 54
   * no signal. Deleted afterwards and analysed again: the slot stays empty.
   */
  async function withRows(work: () => Promise<void>): Promise<void> {
    const runs = (n: number, rows: [string, string][]): string =>
      rows.map(([event, at]) => `('${org}', gen_random_uuid(), '${check(n)}', '${event}', ${at})`).join(', ');
    const ms = (n: number): string => `date_trunc('second', now()) - interval '10 days' + interval '${String(n)} milliseconds'`;
    await asOwnerWithoutForce(
      ['orgs', 'services', 'checks', 'heartbeat_runs'],
      [
        `INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ('${org}', 'T-192', 'test-t192-heartbeat', 'eu', 'UTC')`,
        `INSERT INTO public.services (org_id, id, name, type) VALUES ('${org}', '${service}', 'cron', 'http')`,
        `INSERT INTO public.checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc, created_at)
         SELECT '${org}', ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '${service}', 'heartbeat',
                '{"cron": "0 2 * * *", "tz": "UTC", "grace_min": 15}', 60, '{}', sha256(('t192-' || n)::bytea), decode('0101' || repeat('00', 40), 'hex'),
                CASE WHEN n = 51 THEN date_trunc('second', now()) - interval '10 days' + interval '5 milliseconds' ELSE now() - interval '400 days' END
           FROM generate_series(1, 54) n`,
        `INSERT INTO public.heartbeat_runs (org_id, id, check_id, event, at)
         SELECT '${org}', gen_random_uuid(), ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
                CASE WHEN k % 97 = 0 THEN 'fail' WHEN k % 3 = 0 THEN 'start' WHEN k % 3 = 1 THEN 'finish' ELSE 'ping' END,
                now() - make_interval(secs => (4000 - k) * 1296)
           FROM generate_series(1, 50) n, generate_series(1, 4000) k`,
        // 51, created at +5 ms: a fail and a ping before it (not read), a start at it, a start after it
        `INSERT INTO public.heartbeat_runs (org_id, id, check_id, event, at) VALUES ${runs(51, [['fail', ms(3)], ['ping', ms(4)], ['start', ms(5)], ['start', ms(9)]])}`,
        `INSERT INTO public.heartbeat_runs (org_id, id, check_id, event, at)
         SELECT '${org}', gen_random_uuid(), '${check(52)}', 'start', now() - make_interval(secs => k * 60) FROM generate_series(1, 3000) k`,
        // 53: a start in the millisecond of the newest end is not of the run in progress; two in the next millisecond are its first
        `INSERT INTO public.heartbeat_runs (org_id, id, check_id, event, at) VALUES ${runs(53, [
          ['start', ms(1)],
          ['ping', ms(2)],
          ['fail', ms(7)],
          ['finish', ms(7)],
          ['start', ms(7)],
          ['start', ms(8)],
          ['start', ms(8)],
          ['start', ms(12)],
        ])}`,
      ],
    );
    try {
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.orgs, public.services, public.checks, public.heartbeat_runs'));
      await work();
    } finally {
      // every row of the test goes with the cascade of the company
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
      await withClient('dozor_owner', (owner) => owner.query('ANALYZE public.orgs, public.services, public.checks, public.heartbeat_runs'));
    }
  }

  it('the statements of the worker say what the index needs: one event and the order of time in every lookup', () => {
    expect(SQL.snapshot).toMatch(/\), l AS MATERIALIZED \(/);
    expect(SQL.snapshot).not.toMatch(/coalesce/i);
    expect(SQL.snapshot.match(/r\.org_id = \$1 AND r\.check_id = \$2 AND r\.event = '(ping|start|finish|fail)'/g)).toHaveLength(5);
    expect(SQL.prune).not.toMatch(/event IN/);
    expect(SQL.prune.match(/n\.event = '(ping|finish|fail|start)' ORDER BY n\.at DESC LIMIT 1/g)).toHaveLength(3);
  });

  it('after up the index is there as written', async () => {
    expect(await indexes()).toEqual(AFTER);
  });

  it('the build locks no other table: 0004-10 names heartbeat_runs only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['heartbeat_runs', 'heartbeat_runs_event_idx']);
  });

  it('on a company with data the sweep and the janitor read through it with the same results; down takes it away; up again', async () => {
    await withRows(async () => {
      const served = await results();
      // the edges, by hand: 51 reads nothing before its creation, 53 starts its open run in the millisecond after the newest end
      const at = (row: unknown, key: string): unknown => (row as Record<string, unknown>)[key];
      expect(at(served.snapshot[50], 'last_fail')).toBeNull();
      expect(at(served.snapshot[50], 'first_start')).toEqual(at(served.snapshot[50], 'since_at'));
      expect((at(served.snapshot[52], 'first_start') as Date).getTime()).toBe((at(served.snapshot[52], 'last_fail') as Date).getTime() + 1);
      expect(at(served.snapshot[53], 'last_ping')).toBeNull();
      expect(served.snapshot).toEqual(served.reference);
      expectServed(await plans());

      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await indexes()).toEqual(BEFORE);
        const without = await plans();
        for (const text of Object.values(without)) expect(text).not.toContain(EVENT_IDX);
        // without it the lookups walk the log of the check and test the event of each row
        expect(readsOf(without.snapshot).filter((read) => /\(event = '(ping|start|finish|fail)'::text\)/.test(read.filter))).toHaveLength(5);
        expect((await results()).snapshot).toEqual(served.snapshot);
      } finally {
        await step.up(qi);
      }
      expect(await indexes()).toEqual(AFTER);
      expectServed(await plans());
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-11: teams on an invite (T-249)', () => {
  const FILE = '0004-11-invite-teams.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000249';
  const invite = (n: number): string => `00000000-0000-4000-8000-0000000002${n.toString().padStart(2, '0')}`;
  /** Runs `work` in one transaction of the app with the company of the test as context. */
  const scoped = async <T>(work: (app: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_app', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  const code = (promise: Promise<unknown>): Promise<string | null> =>
    promise.then(
      () => null,
      (error: unknown) => String(Reflect.get(error as object, 'code')),
    );
  /** An invite n of the test company written by the app; `teams` undefined: the column is left out (the code of before T-249). */
  const insert = (n: number, teams?: readonly (string | null)[]): Promise<string | null> =>
    code(
      scoped((app) =>
        app.query(
          `INSERT INTO public.invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at${teams === undefined ? '' : ', teams'})
           VALUES ($1, $2, $3, 'viewer', 'all', '{}', $4, now() + interval '7 days'${teams === undefined ? '' : ', $5'})`,
          [org, invite(n), `t249-${n}@example.invalid`, createHash('sha256').update(invite(n)).digest(), ...(teams === undefined ? [] : [teams])],
        ),
      ),
    );
  const teamsOf = (): Promise<Record<string, unknown>> =>
    scoped(async (app) => {
      const { rows } = await app.query<{ id: string; teams: unknown }>('SELECT id, teams FROM public.invites WHERE org_id = $1 ORDER BY id', [org]);
      return Object.fromEntries(rows.map((row) => [row.id, row.teams]));
    });
  const columnExists = (): Promise<boolean> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.invites'::regclass AND attname = 'teams' AND NOT attisdropped`,
        )
      ).rows[0]?.n === 1,
    );
  const checkOf = (constraint: string): Promise<string | undefined> =>
    withClient('dozor_owner', async (owner) =>
      (await owner.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`, [constraint])).rows[0]?.def,
    );
  /** The company of the test, deleted afterwards with its invites (the slot stays empty). */
  async function withCompany(work: () => Promise<void>): Promise<void> {
    await scoped((app) => app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-249', 'test-t249-teams', 'ru', 'UTC')`, [org]));
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
    }
  }

  it('the CHECK is the one of memberships.teams, word for word', async () => {
    const own = await checkOf('invites_teams_check');
    expect(own).toBeDefined();
    expect(own).toBe(await checkOf('memberships_teams_check'));
  });

  it('the migration names invites only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['invites']);
  });

  it('up: teams are stored, bounded and fixed; down drops them and the code of before still inserts; up again gives every invite none', async () => {
    await withCompany(async () => {
      const eighty = 'к'.repeat(80);
      expect(await insert(1, ['SRE', 'Платформа', eighty])).toBeNull();
      // the code of before T-249 leaves the column out
      expect(await insert(2)).toBeNull();
      expect(await insert(3, [])).toBeNull();
      // 20 labels is the bound, the 21st is refused; so are a blank one, an empty one, 81 characters and a NULL
      expect(await insert(4, Array.from({ length: 20 }, (_, i) => `t${i}`))).toBeNull();
      expect(await insert(5, Array.from({ length: 21 }, (_, i) => `t${i}`))).toBe('23514');
      expect(await insert(5, [' \t'])).toBe('23514');
      expect(await insert(5, [''])).toBe('23514');
      expect(await insert(5, [`${eighty}к`])).toBe('23514');
      expect(await insert(5, ['SRE', null])).toBe('23514');
      expect(await teamsOf()).toEqual({ [invite(1)]: ['SRE', 'Платформа', eighty], [invite(2)]: [], [invite(3)]: [], [invite(4)]: Array.from({ length: 20 }, (_, i) => `t${i}`) });
      // no UPDATE: the teams of an invite are fixed when it is made
      expect(await code(scoped((app) => app.query(`UPDATE public.invites SET teams = '{x}' WHERE id = $1`, [invite(2)])))).toBe('42501');

      const up1 = await catalog();
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(up1);
        expect(await columnExists()).toBe(false);
        expect(await insert(6)).toBeNull();
        expect(await insert(7, ['SRE'])).toBe('42703');
      } finally {
        await step.up(qi);
      }
      expect(await columnExists()).toBe(true);
      // up, down, up: the same catalog (column, CHECK, default and grant), the dropped column normalised away
      expect(await catalog()).toEqual(up1);
      // every invite that was there gets the default: the labels of before the down are gone (see the rollback note of the migration)
      expect(Object.values(await teamsOf())).toEqual([[], [], [], [], []]);
      expect(await insert(7, ['SRE'])).toBeNull();
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-12: hashes of the subscriber mail links (T-270)', () => {
  const FILE = '0004-12-subscriber-link-hashes.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000270';
  const page = '00000000-0000-4000-8000-000000002701';
  const subscriber = (n: number): string => `00000000-0000-4000-8000-0000000027${n.toString().padStart(2, '0')}`;
  /** Runs `work` in one transaction of the app with the company of the test as context. */
  const scoped = async <T>(work: (app: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_app', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  const code = (promise: Promise<unknown>): Promise<string | null> =>
    promise.then(
      () => null,
      (error: unknown) => String(Reflect.get(error as object, 'code')),
    );
  /** A subscriber n as the code of before T-270 inserts it: without the new columns. */
  const insert = (n: number): Promise<string | null> =>
    code(
      scoped((app) =>
        app.query(`INSERT INTO public.subscribers (org_id, id, page_id, type, value) VALUES ($1, $2, $3, 'email', $4)`, [org, subscriber(n), page, `t270-${n}@example.invalid`]),
      ),
    );
  const update = (n: number, set: string, values: readonly unknown[]): Promise<string | null> =>
    code(scoped((app) => app.query(`UPDATE public.subscribers SET ${set} WHERE org_id = $1 AND id = $2`, [org, subscriber(n), ...values])));
  const bytes = (length: number): Buffer => Buffer.alloc(length, 7);
  const columns = (): Promise<string[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ name: string }>(
          `SELECT attname AS name FROM pg_attribute WHERE attrelid = 'public.subscribers'::regclass AND attname IN ('confirm_hash', 'confirm_issued_at')
            AND NOT attisdropped ORDER BY attname`,
        )
      ).rows.map((row) => row.name),
    );
  /** An unsubscribe hash of subscriber n, as the app writes it. */
  const link = (n: number, hash: Buffer): Promise<string | null> =>
    code(scoped((app) => app.query('INSERT INTO public.unsubscribe_links (org_id, subscriber_id, link_hash) VALUES ($1, $2, $3)', [org, subscriber(n), hash])));
  /** Rows of unsubscribe_links of the company per subscriber, as the app reads them; {} when the table is gone. */
  const linked = (): Promise<Record<string, number>> =>
    scoped(async (app) => {
      const there = (await app.query<{ t: string | null }>(`SELECT to_regclass('public.unsubscribe_links')::text AS t`)).rows[0]?.t;
      if (there === null || there === undefined) return {};
      const { rows } = await app.query<{ id: string; n: number }>('SELECT subscriber_id AS id, count(*)::int AS n FROM public.unsubscribe_links WHERE org_id = $1 GROUP BY 1', [org]);
      return Object.fromEntries(rows.map((row) => [row.id, row.n]));
    });
  /** The company of the test with one page, deleted afterwards with its subscribers (the slot stays empty). */
  async function withPage(work: () => Promise<void>): Promise<void> {
    await scoped(async (app) => {
      await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-270', 'test-t270-links', 'ru', 'UTC')`, [org]);
      await app.query(`INSERT INTO public.status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'T-270', 'test-t270-page', '{}'::jsonb)`, [org, page]);
    });
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
    }
  }

  it('the migration names subscribers and its own table only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['subscribers', 'unsubscribe_links']);
  });

  it('up: 32-byte hashes, a confirm hash with its time, rows of unsubscribe hashes going with the subscriber; down and up again', async () => {
    await withPage(async () => {
      // the code of before T-270 inserts subscribers without the columns: NULL
      expect(await insert(1)).toBeNull();
      expect(await insert(2)).toBeNull();
      const now = new Date();
      expect(await update(1, 'confirm_hash = $3, confirm_issued_at = $4', [bytes(32), now])).toBeNull();
      // a hash without its time, a time without a hash, a hash of another length
      expect(await update(2, 'confirm_hash = $3', [bytes(32)])).toBe('23514');
      expect(await update(2, 'confirm_issued_at = $3', [now])).toBe('23514');
      expect(await update(2, 'confirm_hash = $3, confirm_issued_at = $4', [bytes(31), now])).toBe('23514');
      expect(await update(2, 'confirm_hash = $3, confirm_issued_at = $4', [bytes(33), now])).toBe('23514');
      // a stop clears both together
      expect(await update(1, 'confirm_hash = NULL, confirm_issued_at = NULL', [])).toBeNull();
      // the subscriber row is inserted without them, as before
      expect(
        await code(
          scoped((app) =>
            app.query(`INSERT INTO public.subscribers (org_id, id, page_id, type, value, confirm_hash) VALUES ($1, $2, $3, 'email', 'x@example.invalid', $4)`, [org, subscriber(3), page, bytes(32)]),
          ),
        ),
      ).toBe('42501');
      // unsubscribe hashes: 32 bytes, one row each, of a subscriber of the company; the same hash twice is one row
      expect(await link(1, bytes(32))).toBeNull();
      expect(await link(1, bytes(32))).toBe('23505');
      expect(await link(1, Buffer.alloc(32, 8))).toBeNull();
      expect(await link(2, bytes(32))).toBeNull();
      for (const length of [0, 31, 33]) expect(await link(2, Buffer.alloc(length, 9))).toBe('23514');
      expect(await link(9, bytes(32))).toBe('23503');
      expect(await linked()).toEqual({ [subscriber(1)]: 2, [subscriber(2)]: 1 });
      // never changed, only written and deleted
      expect(await code(scoped((app) => app.query(`UPDATE public.unsubscribe_links SET link_hash = $2 WHERE org_id = $1`, [org, Buffer.alloc(32, 5)])))).toBe('42501');
      expect(await code(scoped((app) => app.query(`DELETE FROM public.unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2`, [org, subscriber(2)])))).toBeNull();
      // the rows go with the subscriber
      expect(await code(scoped((app) => app.query(`DELETE FROM public.subscribers WHERE org_id = $1 AND id = $2`, [org, subscriber(1)])))).toBeNull();
      expect(await linked()).toEqual({});
      expect(await link(2, bytes(32))).toBeNull();

      const up1 = await catalog();
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(up1);
        expect(await columns()).toEqual([]);
        // the code of before works on the schema of before
        expect(await insert(4)).toBeNull();
        expect(await update(4, 'confirmed_at = now(), unsubscribed_at = now()', [])).toBeNull();
        expect(await update(4, 'confirm_hash = $3', [bytes(32)])).toBe('42703');
      } finally {
        await step.up(qi);
      }
      expect(await columns()).toEqual(['confirm_hash', 'confirm_issued_at']);
      // up, down, up: the same catalog (columns, CHECKs, table, policy, grants), the dropped columns normalised away
      expect(await catalog()).toEqual(up1);
      // the hashes of before the down are gone (see the rollback note of the migration)
      expect(await linked()).toEqual({});
      expect(await link(4, bytes(32))).toBeNull();
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-13: the pause of the cloud runs of a check (T-353)', () => {
  const FILE = '0004-13-check-cloud-pause.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000000353';
  const service = '00000000-0000-4000-8000-000000003531';
  const check = (n: number): string => `00000000-0000-4000-8000-0000000035${n.toString().padStart(2, '0')}`;
  /** Runs `work` in one transaction of `role` with the company of the test as context. */
  const scoped = async <T>(work: (client: pg.Client) => Promise<T>, role: 'dozor_app' | 'dozor_system' = 'dozor_app'): Promise<T> =>
    withClient(role, async (client) => {
      await client.query('BEGIN');
      try {
        if (role === 'dozor_app') await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  const code = (promise: Promise<unknown>): Promise<string | null> =>
    promise.then(
      () => null,
      (error: unknown) => String(Reflect.get(error as object, 'code')),
    );
  /** A cloud check n as the code of before T-353 inserts it: without the new columns. */
  const insert = (n: number): Promise<string | null> =>
    code(
      scoped((app) =>
        app.query(`INSERT INTO public.checks (org_id, id, service_id, kind, config, interval_s, run_from) VALUES ($1, $2, $3, 'tcp', '{"host": "a.example.com", "port": 443}', 60, '{fra}')`, [
          org,
          check(n),
          service,
        ]),
      ),
    );
  const update = (n: number, set: string, values: readonly unknown[]): Promise<string | null> =>
    code(scoped((app) => app.query(`UPDATE public.checks SET ${set} WHERE org_id = $1 AND id = $2`, [org, check(n), ...values])));
  const paused = (): Promise<Record<string, unknown>> =>
    scoped(async (app) => {
      const { rows } = await app.query<{ id: string; reason: unknown }>('SELECT id, cloud_paused_reason AS reason FROM public.checks WHERE org_id = $1 ORDER BY id', [org]);
      return Object.fromEntries(rows.map((row) => [row.id, row.reason]));
    });
  const columns = (): Promise<string[]> =>
    withClient('dozor_owner', async (owner) =>
      (
        await owner.query<{ name: string }>(
          `SELECT attname AS name FROM pg_attribute WHERE attrelid = 'public.checks'::regclass AND attname IN ('cloud_paused_reason', 'cloud_paused_at')
            AND NOT attisdropped ORDER BY attname`,
        )
      ).rows.map((row) => row.name),
    );
  /** The company of the test with one service, deleted afterwards with its checks (the slot stays empty). */
  async function withService(work: () => Promise<void>): Promise<void> {
    await scoped(async (app) => {
      await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-353', 'test-t353-pause', 'ru', 'UTC')`, [org]);
      await app.query(`INSERT INTO public.services (org_id, id, name, type) VALUES ($1, $2, 'shop', 'http')`, [org, service]);
    });
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['orgs'], [`DELETE FROM public.orgs WHERE id = '${org}'`]);
    }
  }

  it('the migration names checks only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['checks']);
  });

  it('up: a reason of the list with its time, both or neither, written by the app only, read by the scheduler; down and up again', async () => {
    await withService(async () => {
      // the code of before T-353 inserts checks without the columns: they run
      expect(await insert(1)).toBeNull();
      expect(await insert(2)).toBeNull();
      expect(await paused()).toEqual({ [check(1)]: null, [check(2)]: null });
      const now = new Date();
      expect(await update(1, 'cloud_paused_reason = $3, cloud_paused_at = $4', ['domain_revoked', now])).toBeNull();
      // a reason not on the list, a reason without its time, a time without a reason
      expect(await update(2, 'cloud_paused_reason = $3, cloud_paused_at = $4', ['maintenance', now])).toBe('23514');
      expect(await update(2, 'cloud_paused_reason = $3', ['domain_revoked'])).toBe('23514');
      expect(await update(2, 'cloud_paused_at = $3', [now])).toBe('23514');
      expect(await paused()).toEqual({ [check(1)]: 'domain_revoked', [check(2)]: null });
      // a resume clears both together
      expect(await update(1, 'cloud_paused_reason = NULL, cloud_paused_at = NULL', [])).toBeNull();
      // never inserted: a new check runs
      expect(
        await code(
          scoped((app) =>
            app.query(
              `INSERT INTO public.checks (org_id, id, service_id, kind, config, interval_s, run_from, cloud_paused_reason, cloud_paused_at)
               VALUES ($1, $2, $3, 'tcp', '{"host": "a.example.com", "port": 443}', 60, '{fra}', 'domain_revoked', now())`,
              [org, check(3), service],
            ),
          ),
        ),
      ).toBe('42501');
      // the scheduler reads the reason, not the time, and writes neither
      expect(await code(scoped((system) => system.query('SELECT id, cloud_paused_reason FROM public.checks WHERE org_id = $1', [org]), 'dozor_system'))).toBeNull();
      expect(await code(scoped((system) => system.query('SELECT cloud_paused_at FROM public.checks WHERE org_id = $1', [org]), 'dozor_system'))).toBe('42501');
      expect(await code(scoped((system) => system.query(`UPDATE public.checks SET cloud_paused_reason = NULL WHERE org_id = $1`, [org]), 'dozor_system'))).toBe('42501');
      expect(await update(2, 'cloud_paused_reason = $3, cloud_paused_at = $4', ['domain_revoked', now])).toBeNull();

      const up1 = await catalog();
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(up1);
        expect(await columns()).toEqual([]);
        // the code of before works on the schema of before
        expect(await insert(4)).toBeNull();
        expect(await update(4, 'interval_s = 300', [])).toBeNull();
        expect(await update(4, 'cloud_paused_reason = $3', ['domain_revoked'])).toBe('42703');
      } finally {
        await step.up(qi);
      }
      expect(await columns()).toEqual(['cloud_paused_at', 'cloud_paused_reason']);
      // up, down, up: the same catalog (columns, CHECKs, grants), the dropped columns normalised away
      expect(await catalog()).toEqual(up1);
      // the pauses of before the down are gone: every check runs (see the rollback note of the migration)
      expect(await paused()).toEqual({ [check(1)]: null, [check(2)]: null, [check(4)]: null });
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-14: the environments a person reaches, in the scope of the account (T-374)', () => {
  const FILE = '0004-14-environments-own-read.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const orgX = '00000000-0000-4000-8000-000000003741';
  const orgY = '00000000-0000-4000-8000-000000003742';
  const prodX = '00000000-0000-4000-8000-000000037411';
  const stageX = '00000000-0000-4000-8000-000000037412';
  const prodY = '00000000-0000-4000-8000-000000037421';
  const limited = '00000000-0000-4000-8000-00000003741a';
  const owner = '00000000-0000-4000-8000-00000003741b';
  const elsewhere = '00000000-0000-4000-8000-00000003742c';
  /** One transaction of dozor_app with this context (app.org_id left unset for null). */
  const asApp = async <T>(org: string | null, user: string | null, work: (client: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_app', async (client) => {
      await client.query('BEGIN');
      try {
        if (org !== null) await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
        if (user !== null) await client.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  /** The environments the account `user` sees with no company set: what GET /me/orgs reads. */
  const reached = (user: string): Promise<string[]> =>
    asApp(null, user, async (app) => (await app.query<{ id: string }>('SELECT id FROM public.environments ORDER BY id')).rows.map((row) => row.id));
  const join = (org: string, user: string, role: string, scope: string[] | null): Promise<unknown> =>
    asApp(org, user, async (app) => {
      await app.query(`INSERT INTO public.users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'UTC') ON CONFLICT DO NOTHING`, [user, `t374-${user.slice(-4)}@example.invalid`]);
      await app.query(`INSERT INTO public.memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, $4, $5)`, [
        org,
        user,
        role,
        scope === null ? 'all' : 'list',
        scope ?? [],
      ]);
    });
  async function withCompanies(work: () => Promise<void>): Promise<void> {
    for (const [org, slug, envs] of [
      [orgX, 'test-t374-x', [[prodX, 'production'], [stageX, 'staging']]],
      [orgY, 'test-t374-y', [[prodY, 'production']]],
    ] as const) {
      await asApp(org, null, async (app) => {
        await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, $2, $2, 'ru', 'UTC')`, [org, slug]);
        for (const [id, key] of envs) await app.query(`INSERT INTO public.environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $3, false)`, [org, id, key]);
      });
    }
    await join(orgX, owner, 'owner', null);
    await join(orgX, limited, 'viewer', [stageX]);
    await join(orgY, elsewhere, 'engineer', null);
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['orgs', 'users'], [`DELETE FROM public.orgs WHERE id IN ('${orgX}', '${orgY}')`, `DELETE FROM public.users WHERE id IN ('${limited}', '${owner}', '${elsewhere}')`]);
    }
  }

  it('the migration names environments and memberships only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['environments', 'memberships']);
  });

  it('up: an account sees only the environments its memberships reach, read only; a removed membership sees none; down and up again', async () => {
    await withCompanies(async () => {
      expect(await reached(owner)).toEqual([prodX, stageX]);
      expect(await reached(limited)).toEqual([stageX]);
      expect(await reached(elsewhere)).toEqual([prodY]);
      // no account, no company: nothing
      expect(await asApp(null, null, async (app) => (await app.query('SELECT id FROM public.environments')).rowCount)).toBe(0);
      // inside a company scope the tenant policy alone decides, as before
      expect(await asApp(orgY, limited, async (app) => (await app.query<{ id: string }>('SELECT id FROM public.environments')).rows.map((r) => r.id))).toEqual([prodY]);
      // read only: an account cannot rename an environment it reaches
      expect(await asApp(null, owner, async (app) => (await app.query(`UPDATE public.environments SET name = 'renamed' WHERE id = $1`, [prodX])).rowCount)).toBe(0);
      // a membership that is removed reaches nothing any more
      await asApp(orgX, null, (app) => app.query('DELETE FROM public.memberships WHERE org_id = $1 AND user_id = $2', [orgX, limited]));
      expect(await reached(limited)).toEqual([]);

      const up1 = await catalog();
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(up1);
        // the schema of before: nothing without a company
        expect(await reached(owner)).toEqual([]);
      } finally {
        await step.up(qi);
      }
      expect(await catalog()).toEqual(up1);
      expect(await reached(owner)).toEqual([prodX, stageX]);
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-18: the last account owns a Telegram id (T-371)', () => {
  const FILE = '0004-18-telegram-claims.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const holder = '00000000-0000-4000-8000-0000000371a1';
  const caller = '00000000-0000-4000-8000-0000000371a2';
  const bystander = '00000000-0000-4000-8000-0000000371a3';
  const TG = '7137100001';
  const OTHER = '7137100002';
  /** One transaction of dozor_app in the scope of the account `user`, rolled back on any error. */
  const asUser = async <T>(user: string, work: (client: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_app', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  const stateOf = async (work: () => Promise<unknown>): Promise<string | null> => {
    try {
      await work();
      return null;
    } catch (error) {
      return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'no SQLSTATE';
    }
  };
  /** The contacts of `user` as that account sees them: `type value`. */
  const contactsOf = (user: string): Promise<string[]> =>
    asUser(user, async (app) =>
      (await app.query<{ line: string }>(`SELECT type || ' ' || value AS line FROM public.user_contacts WHERE user_id = $1 ORDER BY 1`, [user])).rows.map((row) => row.line),
    );
  async function withPeople(work: () => Promise<void>): Promise<void> {
    const people: [string, [string, string][]][] = [
      // a Telegram contact of TG and, in another channel, the same text: only the Telegram one may move
      [holder, [['telegram', TG], ['email', TG]]],
      [caller, []],
      [bystander, [['telegram', OTHER]]],
    ];
    for (const [user, contacts] of people) {
      await asUser(user, async (app) => {
        await app.query(`INSERT INTO public.users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'UTC')`, [user, `t371-${user.slice(-2)}@example.invalid`]);
        for (const [type, value] of contacts) {
          await app.query(`INSERT INTO public.user_contacts (user_id, id, type, value, verified_at) VALUES ($1, gen_random_uuid(), $2, $3, now())`, [user, type, value]);
        }
      });
    }
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['users'], [`DELETE FROM public.users WHERE id IN ('${holder}', '${caller}', '${bystander}')`]);
    }
  }

  it('the migration names telegram_claims, user_contacts (and its new index) and users only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['telegram_claims', 'user_contacts', 'user_contacts_telegram_value_idx', 'users']);
  });

  it('up: only while it holds a claim an account reads and deletes the Telegram contacts of exactly that id; down and up again', async () => {
    await withPeople(async () => {
      // without a claim: nothing of another account is seen or deleted
      await asUser(caller, async (app) => {
        expect((await app.query('SELECT 1 FROM public.user_contacts WHERE user_id <> $1', [caller])).rowCount).toBe(0);
        expect((await app.query('DELETE FROM public.user_contacts WHERE value = $1', [TG])).rowCount).toBe(0);
      });
      // a claim of the caller: the Telegram row of TG of any account, nothing else; no UPDATE; the claim is gone again before the commit
      await asUser(caller, async (app) => {
        await app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [caller, TG]);
        const seen = await app.query<{ user_id: string; type: string }>('SELECT user_id, type FROM public.user_contacts WHERE user_id <> $1', [caller]);
        expect(seen.rows).toEqual([{ user_id: holder, type: 'telegram' }]);
        expect((await app.query('UPDATE public.user_contacts SET verified_at = NULL WHERE user_id = $1', [holder])).rowCount).toBe(0);
        expect((await app.query('DELETE FROM public.user_contacts WHERE user_id <> $1', [caller])).rowCount).toBe(1);
        expect((await app.query('DELETE FROM public.telegram_claims WHERE user_id = $1', [caller])).rowCount).toBe(1);
      });
      expect(await contactsOf(holder)).toEqual([`email ${TG}`]);
      expect(await contactsOf(bystander)).toEqual([`telegram ${OTHER}`]);
      // a claim is a row of its account: not in the name of another one, not of a value that is no Telegram id; nobody sees another's
      expect(await stateOf(() => asUser(caller, (app) => app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [holder, OTHER])))).toBe('42501');
      for (const value of ['0', '-5', '07', 'abc', '1'.repeat(17), '']) {
        expect(await stateOf(() => asUser(caller, (app) => app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [caller, value]))), value).toBe('23514');
      }
      expect(await stateOf(() => asUser(caller, (app) => app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [caller, '9'.repeat(16)])))).toBeNull();
      expect(await asUser(holder, async (app) => (await app.query('SELECT 1 FROM public.telegram_claims')).rowCount)).toBe(0);
      expect(await stateOf(() => asUser(caller, (app) => app.query('UPDATE public.telegram_claims SET telegram_id = $1', [OTHER])))).toBe('42501');
      // the key is the id alone: a second account cannot hold a claim of the same id at the same time
      expect(await stateOf(() => asUser(holder, (app) => app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [holder, '9'.repeat(16)])))).toBe('23505');
      // dozor_system has no right on the claims
      expect(await stateOf(() => withClient('dozor_system', (system) => system.query('SELECT 1 FROM public.telegram_claims')))).toBe('42501');
      // a claim of the bystander's id: its holder takes exactly that row (the caller already holds another claim, each id stands alone)
      await asUser(caller, async (app) => {
        await app.query('INSERT INTO public.telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [caller, OTHER]);
        expect((await app.query('DELETE FROM public.user_contacts WHERE value = $1 AND user_id <> $2', [OTHER, caller])).rowCount).toBe(1);
        await app.query('DELETE FROM public.telegram_claims WHERE user_id = $1', [caller]);
      });
      expect(await contactsOf(bystander)).toEqual([]);

      const up1 = await catalog();
      const qi = queryInterface();
      expect(laterThan(FILE)).toContain('0004-22-telegram-moved-mail.cjs');
      await withLaterTakenBack(FILE, qi, async () => {
        const before = await catalog();
        await step.down(qi);
        try {
          expect(await catalog()).not.toEqual(before);
          // the schema of before: no claims, the contacts of another account are out of reach
          expect(await stateOf(() => asUser(caller, (app) => app.query('SELECT 1 FROM public.telegram_claims')))).toBe('42P01');
          expect(await contactsOf(holder)).toEqual([`email ${TG}`]);
          expect(await asUser(caller, async (app) => (await app.query('SELECT 1 FROM public.user_contacts WHERE user_id <> $1', [caller])).rowCount)).toBe(0);
        } finally {
          await step.up(qi);
        }
        expect(await catalog()).toEqual(before);
      });
      expect(await catalog()).toEqual(up1);
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-23: an override created later is newer, also after waiting on the schedule lock (T-275)', () => {
  const FILE = '0004-23-override-created-clock.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const org = '00000000-0000-4000-8000-000000002750';
  const schedule = '00000000-0000-4000-8000-000000002751';
  const user = '00000000-0000-4000-8000-000000002752';
  const STARTS = new Date('2027-01-04T09:00:00Z');
  const ENDS = new Date('2027-01-05T09:00:00Z');
  /** A transaction of dozor_app in the company of the test, on a connection of its own; finished by the caller. */
  async function begin(client: pg.Client): Promise<void> {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.org_id', $1, true)`, [org]);
  }
  const lockSchedule = (client: pg.Client): Promise<unknown> =>
    client.query('SELECT 1 AS locked FROM public.schedules WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [org, schedule]);
  const insertOverride = (client: pg.Client, id: string): Promise<unknown> =>
    client.query(`INSERT INTO public.schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at) VALUES ($1, $2, $3, 'manual', $4, $5, $6)`, [
      org,
      id,
      schedule,
      user,
      STARTS,
      ENDS,
    ]);
  const defaultOf = (): Promise<unknown> =>
    withClient('dozor_owner', async (owner) => {
      const { rows } = await owner.query<{ expr: string }>(
        `SELECT pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE d.adrelid = 'public.schedule_overrides'::regclass AND a.attname = 'created_at'`,
      );
      return rows[0]?.expr;
    });
  /** Whether the backend `pid` waits for a lock (pg_locks is readable by every role). */
  const waiting = (pid: number): Promise<boolean> =>
    withClient('dozor_owner', async (owner) => {
      const { rows } = await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted', [pid]);
      return (rows[0]?.n ?? 0) > 0;
    });

  /**
   * Two writers of one schedule as the API runs them: `late` BEGINs first, `early` BEGINs after it, locks the schedule and inserts; `late`
   * asks for the lock and waits; `early` commits; `late` inserts and commits. The override of `late` is made later. Returns both stamps
   * and the override the readers take as the newest (created_at DESC, id).
   */
  async function race(early: string, late: string): Promise<{ early: number; late: number; newest: string }> {
    return withClient('dozor_app', async (b) => {
      await begin(b);
      const pid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? -1;
      // a gap, so that the transaction of `early` begins at a later millisecond than the one of `late`
      await new Promise((resolve) => setTimeout(resolve, 25));
      let lateLocked: Promise<unknown> = Promise.resolve();
      await withClient('dozor_app', async (a) => {
        await begin(a);
        try {
          await lockSchedule(a);
          await insertOverride(a, early);
          lateLocked = lockSchedule(b);
          // `late` is queued on the lock of the schedule before `early` commits
          for (let i = 0; i < 200 && !(await waiting(pid)); i++) await new Promise((resolve) => setTimeout(resolve, 10));
          expect(await waiting(pid)).toBe(true);
          // the commit of `early` lies at a later millisecond than its insert
          await a.query('SELECT pg_sleep(0.02)');
          await a.query('COMMIT');
        } catch (error) {
          await a.query('ROLLBACK');
          throw error;
        }
      });
      try {
        await lateLocked;
        await insertOverride(b, late);
        await b.query('COMMIT');
      } catch (error) {
        await b.query('ROLLBACK');
        throw error;
      }
      return withClient('dozor_app', async (r) => {
        await begin(r);
        const { rows } = await r.query<{ id: string; at: string }>(
          `SELECT id, (extract(epoch FROM created_at) * 1000)::bigint::text AS at FROM public.schedule_overrides
            WHERE org_id = $1 AND schedule_id = $2 AND id IN ($3, $4) ORDER BY created_at DESC, id`,
          [org, schedule, early, late],
        );
        await r.query('COMMIT');
        const at = (id: string): number => Number(rows.find((row) => row.id === id)?.at);
        return { early: at(early), late: at(late), newest: rows[0]?.id ?? '' };
      });
    });
  }
  const id = (n: number): string => `00000000-0000-4000-8000-0000000275${n.toString().padStart(2, '0')}`;

  async function withSchedule(work: () => Promise<void>): Promise<void> {
    await withClient('dozor_app', async (app) => {
      await begin(app);
      try {
        await app.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
        await app.query(`INSERT INTO public.orgs (id, name, slug, region, timezone) VALUES ($1, 'T-275', 'test-t275-overrides', 'ru', 'UTC')`, [org]);
        await app.query(`INSERT INTO public.users (id, email, locale, timezone) VALUES ($1, 't275@example.invalid', 'ru', 'UTC')`, [user]);
        await app.query(`INSERT INTO public.memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')`, [org, user]);
        await app.query(
          `INSERT INTO public.schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date) VALUES ($1, $2, 'Night', 'UTC', 1, '09:00', '2026-03-02')`,
          [org, schedule],
        );
        await app.query('COMMIT');
      } catch (error) {
        await app.query('ROLLBACK');
        throw error;
      }
    });
    try {
      await work();
    } finally {
      await asOwnerWithoutForce(['orgs', 'users'], [`DELETE FROM public.orgs WHERE id = '${org}'`, `DELETE FROM public.users WHERE id = '${user}'`]);
    }
  }

  it('the migration names schedule_overrides only', () => {
    const tables = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(tables).toEqual(['schedule_overrides']);
  });

  it('up: the writer that waited stamps after the one it waited for; down: it stamped before (the defect); up again: the same catalog', async () => {
    await withSchedule(async () => {
      expect(await defaultOf()).toBe(`date_trunc('milliseconds'::text, clock_timestamp())`);
      const now = await race(id(1), id(2));
      expect(now.late).toBeGreaterThan(now.early);
      expect(now.newest).toBe(id(2));
      // the default stays the only writer of the column
      const named = await withClient('dozor_app', async (app) => {
        await begin(app);
        try {
          await app.query(`INSERT INTO public.schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_at) VALUES ($1, $2, $3, 'manual', $4, $5, $6, $7)`, [
            org,
            id(9),
            schedule,
            user,
            STARTS,
            ENDS,
            new Date(),
          ]);
          return null;
        } catch (error) {
          return String(Reflect.get(error as object, 'code'));
        } finally {
          await app.query('ROLLBACK');
        }
      });
      expect(named).toBe('42501');

      const up1 = await catalog();
      const qi = queryInterface();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(up1);
        expect(await defaultOf()).toBe(`date_trunc('milliseconds'::text, now())`);
        // the schema of before: the writer that waited keeps the instant it began, before the override it waited for
        const before = await race(id(3), id(4));
        expect(before.late).toBeLessThan(before.early);
        expect(before.newest).toBe(id(3));
      } finally {
        await step.up(qi);
      }
      expect(await catalog()).toEqual(up1);
      expect(await defaultOf()).toBe(`date_trunc('milliseconds'::text, clock_timestamp())`);
      const again = await race(id(5), id(6));
      expect(again.late).toBeGreaterThan(again.early);
      expect(again.newest).toBe(id(6));
    });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-24: the operator tables (T-197)', () => {
  const FILE = '0004-24-operator-tables.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const operatorId = '00000000-0000-4000-8000-000000001971';
  /** The rights of dozor_operator and dozor_stats on this database and its schema, and which of the four tables exist. */
  const state = (): Promise<Record<string, unknown>> =>
    withClient('dozor_owner', async (owner) => {
      const { rows } = await owner.query<Record<string, unknown>>(
        `SELECT has_database_privilege('dozor_operator', current_database(), 'CONNECT') AS connect,
                has_schema_privilege('dozor_operator', 'public', 'USAGE') AS operator_usage,
                has_schema_privilege('dozor_stats', 'public', 'USAGE') AS stats_usage,
                ARRAY(SELECT t FROM unnest(ARRAY['operators', 'operator_audit_log', 'abuse_flags', 'org_signups']) t
                       WHERE to_regclass('public.' || t) IS NOT NULL ORDER BY 1) AS tables`,
      );
      return rows[0] ?? {};
    });
  const asOperator = <T>(fn: (client: pg.Client) => Promise<T>): Promise<T> =>
    withClient('dozor_operator', (client) => asContext(client, { 'app.operator_id': operatorId }, () => fn(client)));

  it('the migration names its four tables, their two trigger functions and orgs only', () => {
    const named = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].sort();
    expect(named).toEqual(['abuse_flags', 'operator_audit_append_only', 'operator_audit_log', 'operators', 'org_signups', 'org_signups_delete_expired_only', 'orgs']);
  });

  it('up: dozor_operator connects and works its tables only; down: no table and no right left; up again: the same catalog', async () => {
    expect(await state()).toEqual({ connect: true, operator_usage: true, stats_usage: true, tables: ['abuse_flags', 'operator_audit_log', 'operators', 'org_signups'] });
    // in the scope of an operator it writes and reads its registry, and reads no table of a company
    await asOperator(async (op) => {
      await op.query(`INSERT INTO public.operators (id, name, credential_hash) VALUES ($1, 'T-197', decode(repeat('ab', 32), 'hex'))`, [operatorId]);
      expect((await op.query('SELECT 1 FROM public.operators WHERE id = $1', [operatorId])).rowCount).toBe(1);
      expect(await sqlState(() => op.query('SELECT 1 FROM public.orgs'))).toBe('42501');
    });
    const up1 = await catalog();
    const qi = queryInterface();
    expect(laterThan(FILE)).toContain('0004-25-operator-stats.cjs');
    await withLaterTakenBack(FILE, qi, async () => {
      const before = await catalog();
      await step.down(qi);
      try {
        expect(await catalog()).not.toEqual(before);
        expect(await state()).toEqual({ connect: false, operator_usage: false, stats_usage: false, tables: [] });
        // the role exists on the cluster, the database refuses it
        expect(await sqlState(() => withClient('dozor_operator', (op) => op.query('SELECT 1')))).toBe('42501');
      } finally {
        await step.up(qi);
      }
      expect(await catalog()).toEqual(before);
    });
    expect(await catalog()).toEqual(up1);
    expect(await state()).toEqual({ connect: true, operator_usage: true, stats_usage: true, tables: ['abuse_flags', 'operator_audit_log', 'operators', 'org_signups'] });
    expect(await applied()).toContain(FILE);
  });
});

describe('0004-25: the aggregates of dozor_stats (T-197)', () => {
  const FILE = '0004-25-operator-stats.cjs';
  const step = frame.migration(FILE, stepsOf(FILE));
  const state = (): Promise<Record<string, unknown>> =>
    withClient('dozor_owner', async (owner) => {
      const { rows } = await owner.query<Record<string, unknown>>(
        `SELECT (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'stats\\_%') AS functions,
                (SELECT count(*)::int FROM pg_proc p WHERE p.proowner = 'dozor_stats'::regrole) AS owned,
                (SELECT count(*)::int FROM pg_policies WHERE 'dozor_stats' = ANY (roles)) AS policies,
                (SELECT count(*)::int FROM information_schema.column_privileges WHERE grantee = 'dozor_stats') AS columns,
                to_regclass('public.outbox_deliveries_created_idx') IS NOT NULL AS idx,
                has_schema_privilege('dozor_stats', 'public', 'CREATE') AS stats_create`,
      );
      return rows[0] ?? {};
    });
  const UP = { functions: 7, owned: 7, policies: 12, columns: 37, idx: true, stats_create: false };

  it('the migration names the tables of the aggregates and their functions only', () => {
    const named = [...new Set([...JSON.stringify(stepsOf(FILE)).matchAll(/public\.([a-z_]+)/g)].map((m) => m[1] ?? ''))].filter((n) => !n.startsWith('stats_')).sort();
    expect(named).toEqual(
      ['agents', 'audit_log', 'check_due', 'checks', 'incident_alerts', 'incidents', 'memberships', 'org_signups', 'orgs', 'outbox', 'outbox_deliveries_created_idx', 'service_envs', 'sessions'].sort(),
    );
  });

  it('up: dozor_operator runs the aggregates, owned by dozor_stats; down: none of them, no policy or column of dozor_stats; up again', async () => {
    expect(await state()).toEqual(UP);
    const run = (): Promise<string | null> => sqlState(() => withClient('dozor_operator', (op) => op.query(`SELECT * FROM public.stats_totals(now(), now())`)));
    expect(await run()).toBeNull();
    const up1 = await catalog();
    const qi = queryInterface();
    expect(laterThan(FILE)).toEqual([]);
    await step.down(qi);
    try {
      expect(await catalog()).not.toEqual(up1);
      expect(await state()).toEqual({ functions: 0, owned: 0, policies: 0, columns: 0, idx: false, stats_create: false });
      expect(await run()).toBe('42883');
    } finally {
      await step.up(qi);
    }
    expect(await catalog()).toEqual(up1);
    expect(await state()).toEqual(UP);
    expect(await run()).toBeNull();
    expect(await applied()).toContain(FILE);
  });
});

describe('what a migration runs', () => {
  it.each(migrationFiles())('%s is what was recorded', (file) => {
    const recorded = AREAS.flatMap(({ area }) => area.migrations[file] ?? []);
    expect(recorded).toEqual([migrationHash(file)]);
  });
});

describe('sequelize-cli without a URL', () => {
  const run = (args: string[]) => {
    const bin = path.join(path.dirname(load.resolve('sequelize-cli/package.json', { paths: [PACKAGE] })), 'lib', 'sequelize');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DATABASE_|VITEST|NODE_ENV$)/.test(key)));
    return spawnSync(process.execPath, [bin, ...args], { cwd: PACKAGE, encoding: 'utf8', env });
  };

  it.each([[['db:migrate']], [['db:migrate:undo']], [['db:seed:all']], [['--', 'db:migrate']]])('%j does not connect', async (args) => {
    const before = await dump();
    const result = run(args);
    expect(result.status).not.toBe(0);
    expect(await dump()).toEqual(before);
  });

  it('the config file holds no connection and throws', () => {
    expect(() => load(path.join(PACKAGE, 'config', 'config.cjs')) as unknown).toThrow(/No connection is configured/);
    expect(readFileSync(path.join(PACKAGE, 'config', 'config.cjs'), 'utf8')).not.toMatch(/password|127\.0\.0\.1|postgres/);
    expect(run(['db:migrate']).stdout + run(['db:migrate']).stderr).toMatch(/Error reading|No connection/);
  });
});

/** Environment variables for the duration of a step of this test. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}
const seeder = () => load(path.join(PACKAGE, 'seeders', '0001-demo.cjs')) as { up: (qi: unknown) => Promise<void>; down: (qi: unknown) => Promise<void> };

describe('seeders', () => {
  let app: pg.Client;
  const org = '01900000-0000-7000-8000-000000000001';
  const development = { NODE_ENV: 'development' };

  beforeAll(async () => {
    // Companies of other test files would make the seeder refuse (tested below): start from an empty schema.
    rollbackSlot(MAIN);
    cliOk(MAIN, 'db:migrate');
    app = await connect('dozor_app');
  });
  afterAll(async () => {
    await app.end();
    rollbackSlot(MAIN);
    cliOk(MAIN, 'db:migrate');
  });

  const rows = (): Promise<string[]> =>
    asContext(app, { 'app.org_id': org }, async () => {
      const out: string[] = [];
      for (const table of ['users', 'orgs', 'environments', 'memberships', 'services', 'service_envs', 'service_deps', 'agents', 'checks']) {
        const { rows: found } = await app.query<{ row: object }>(`SELECT to_jsonb(t) - 'created_at' - 'updated_at' AS row FROM public.${table} t ORDER BY 1`);
        out.push(...found.map((r) => `${table} ${JSON.stringify(r.row)}`));
      }
      return out;
    });

  it.each([['test'], ['']])('is refused when NODE_ENV is "%s"', async (value) => {
    const { status, output } = cli(MAIN, 'db:seed:all', { env: { NODE_ENV: value } });
    expect(status).not.toBe(0);
    expect(output).not.toContain('seeded');
    expect(await rows()).toEqual([]);
  });

  it('is deterministic and can run again; the demo data has no real person and nobody can sign in', async () => {
    const catalog = await dump();
    cliOk(MAIN, 'db:seed:all', development);
    const first = await rows();
    expect(first.length).toBeGreaterThan(12);
    cliOk(MAIN, 'db:seed:all', development);
    expect(await rows()).toEqual(first);
    // The scripts have no command to take demo data back: the seeder itself, as sequelize-cli would call it.
    await withEnv(development, () => seeder().down(queryInterface()));
    expect(await rows()).toEqual([]);
    cliOk(MAIN, 'db:seed:all', development);
    expect(await rows()).toEqual(first);
    // FORCE is back on every table.
    expect(await dump()).toEqual(catalog);
    for (const line of first) {
      for (const address of line.match(/[\w.-]+@[\w.-]+/g) ?? []) expect(address).toMatch(/\.invalid$/);
      for (const host of line.match(/https:\/\/[^"]+/g) ?? []) expect(host).toMatch(/\.example$/);
    }
    for (const n of [2, 3]) {
      await asContext(app, { 'app.user_id': `01900000-0000-7000-8000-00000000000${n}` }, async () => {
        expect((await app.query('SELECT 1 FROM user_credentials')).rowCount).toBe(0);
        expect((await app.query('SELECT 1 FROM users')).rowCount).toBe(1);
      });
    }
  });

  it('is refused in a database with other companies, and changes nothing', async () => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.org_id', '0190c000-0000-7000-8000-000000000002', true)`);
    await app.query(`INSERT INTO orgs (id, name, slug, region, timezone) VALUES ('0190c000-0000-7000-8000-000000000002', 'x', 'other-company', 'eu', 'UTC')`);
    await app.query('COMMIT');
    const { status, output } = cli(MAIN, 'db:seed:all', { env: development });
    expect(status).not.toBe(0);
    expect(output).toMatch(/without other companies/);
  });

  it('is refused for another server', async () => {
    const seeder = load(path.join(PACKAGE, 'seeders', '0001-demo.cjs')) as { up: (qi: unknown) => Promise<void> };
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      for (const host of ['db.internal', '', undefined, '10.0.0.1']) {
        await expect(seeder.up({ sequelize: { config: { host, database: 'dozor' } } })).rejects.toThrow(/on this machine/);
      }
      await expect(seeder.up({ sequelize: { config: { host: '127.0.0.1', database: 'customers' } } })).rejects.toThrow(/development database/);
    } finally {
      process.env.NODE_ENV = old;
    }
  });
});
