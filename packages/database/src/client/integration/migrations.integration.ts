// Migrations and seeders through the real sequelize-cli. Runs before nothing and leaves both slots migrated and without data.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { Sequelize } from 'sequelize';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dumpCatalog } from '../catalog.ts';
import { access } from '../../models/core/access.ts';
import { asContext, cli, cliOk, connect, DATABASES, failure, MAIN, migrationFiles, PACKAGE, params, type Role, withClient } from './support.ts';

type Run = (sql: string) => Promise<[Record<string, unknown>[], unknown]>;
interface Frame {
  migration: (list: { up: (string | ((q: Run) => Promise<void>))[]; down: string[] }) => {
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

const opened: Sequelize[] = [];
/** What sequelize-cli hands to a migration. */
function queryInterface(role: Role = 'dozor_owner', database: string = MAIN) {
  const { host, port, user, password } = params(role, database);
  const sequelize = new Sequelize({ dialect: 'postgres', dialectModule: pg, host, port, username: user, password, database, logging: false });
  opened.push(sequelize);
  return sequelize.getQueryInterface();
}
const dump = (database: string = MAIN): Promise<string[]> => withClient('dozor_owner', dumpCatalog, database);
const applied = (database: string = MAIN): Promise<string[]> =>
  withClient(
    'dozor_owner',
    async (client) => (await client.query<{ name: string }>('SELECT name FROM "SequelizeMeta" ORDER BY 1')).rows.map((row) => row.name),
    database,
  );

afterEach(async () => {
  for (const sequelize of opened.splice(0)) await sequelize.close();
});

describe.each(DATABASES.map((database) => ({ database })))('$database', ({ database }) => {
  it('up, down, up leaves an identical catalog, down leaves nothing', async () => {
    // Columns that were dropped stay in pg_attribute of a table that lives on: only a real round trip shows them.
    const up1 = await dump(database);
    expect(up1.filter((line) => line.startsWith('relation ')).length).toBe(Object.keys(access.tables).length);
    cliOk(database, 'db:migrate:undo:all');
    expect(await applied(database)).toEqual([]);
    const empty1 = await dump(database);
    expect(empty1.filter((line) => /^(relation|column|constraint|index|policy|trigger|function|type|rule|event trigger) /.test(line))).toEqual([]);
    cliOk(database, 'db:migrate');
    const up2 = await dump(database);
    expect(up2).toEqual(up1);
    cliOk(database, 'db:migrate:undo:all');
    expect(await dump(database)).toEqual(empty1);
    cliOk(database, 'db:migrate');
    expect(await dump(database)).toEqual(up1);
  });

  it('one step back and forward at a time', async () => {
    const full = await dump(database);
    const levels = [full];
    while (levels.length <= migrationFiles().length) {
      cliOk(database, 'db:migrate:undo');
      levels.push(await dump(database));
    }
    expect(new Set(levels.map((level) => level.length)).size).toBe(levels.length);
    cliOk(database, 'db:migrate');
    expect(await dump(database)).toEqual(full);
  });

  it('every file is a .cjs migration and is applied', async () => {
    const files = migrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) expect(file).toMatch(/^\d{4}[a-z0-9-]*\.cjs$/);
    expect(await applied(database)).toEqual(files);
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
    const { up } = frame.migration({ up: [broken.table, 'ALTER TABLE public.users ADD COLUMN extra text', 'SELECT 1 / 0'], down: [] });
    await expect(up(queryInterface())).rejects.toThrow(/nothing was changed \(SQLSTATE 22012\)/);
    expect(await dump()).toEqual(before);
  });

  it.each(migrationFiles())('%s failing at its last statement leaves nothing', async (file) => {
    cliOk(MAIN, 'db:migrate:undo:all');
    const files = migrationFiles();
    for (const earlier of files.slice(0, files.indexOf(file))) await frame.migration(stepsOf(earlier)).up(queryInterface());
    const before = await dump();
    const { up } = frame.migration({ up: [...stepsOf(file).up, 'SELECT 1 / 0'], down: [] });
    await expect(up(queryInterface())).rejects.toThrow(/22012/);
    expect(await dump()).toEqual(before);
    for (const earlier of files.slice(0, files.indexOf(file)).reverse()) await frame.migration(stepsOf(earlier)).down(queryInterface());
    cliOk(MAIN, 'db:migrate');
  });

  it('a failing down leaves everything', async () => {
    const before = await dump();
    const last = migrationFiles().at(-1) ?? '';
    const { down } = frame.migration({ up: [], down: [...stepsOf(last).down, 'SELECT 1 / 0'] });
    await expect(down(queryInterface())).rejects.toThrow(/22012/);
    expect(await dump()).toEqual(before);
  });

  it('reports names and codes, no values', async () => {
    const value = 'very-private-value';
    for (const sql of [`SELECT '${value}'::uuid`, `SELECT '${value}'::int`, `DO $$ BEGIN RAISE EXCEPTION '${value}'; END $$`]) {
      const error = await failure(() => frame.migration({ up: [sql], down: [] }).up(queryInterface()));
      expect(error).toBeInstanceOf(Error);
      expect(`${String(error)}${JSON.stringify(error, Object.getOwnPropertyNames(error))}`).not.toContain(value);
      expect(error).not.toHaveProperty('cause');
    }
    await expect(frame.migration({ up: ['SELEC 1'], down: [] }).up(queryInterface())).rejects.toThrow(/42601.*syntax error/);
  });
});

describe('who and when', () => {
  it.each(['dozor_app', 'dozor_system'] as const)('%s cannot run a migration', async (role) => {
    const before = await dump();
    const { up } = frame.migration({ up: ['SELECT 1'], down: [] });
    await expect(up(queryInterface(role))).rejects.toThrow(/as dozor_owner only/);
    expect(await dump()).toEqual(before);
  });

  it('only one migration at a time: a second one waits for the lock and then fails without a trace', async () => {
    const before = await dump();
    const slow = frame.migration({ up: ['CREATE TABLE public.once (id uuid)', 'SELECT pg_sleep(0.5)'], down: ['DROP TABLE public.once'] });
    const started = Date.now();
    const results = await Promise.allSettled([slow.up(queryInterface()), slow.up(queryInterface())]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : '')).join('')).toMatch(/42P07/);
    // The loser came after the winner, not at the same time.
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    await slow.down(queryInterface());
    expect(await dump()).toEqual(before);
  });

  it('waits for the advisory lock of another session', async () => {
    await withClient('dozor_owner', async (holder) => {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(${frame.LOCK_KEY})`);
      let done = false;
      const run = frame.migration({ up: ['SELECT 1'], down: [] }).up(queryInterface()).then(() => {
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
    await frame
      .migration({ up: [(q) => frame.withoutForce(q, ['orgs'], (run) => run(`DELETE FROM public.orgs WHERE id = '${org}'`))], down: [] })
      .up(qi);
    for (const sequelize of opened.splice(0)) await sequelize.close();
  });

  it('without the helper an UPDATE of the owner silently changes nothing, also with app.org_id', async () => {
    await frame.migration({ up: [`SELECT set_config('app.org_id', '${org}', true)`, `UPDATE public.orgs SET name = 'lost'`], down: [] }).up(queryInterface());
    expect(await nameOf()).toBe('before');
  });

  it('with the helper it changes the rows of every company, and FORCE is back', async () => {
    const step = (q: Run): Promise<void> => frame.withoutForce(q, ['orgs'], (run) => run(`UPDATE public.orgs SET name = 'after' WHERE id = '${org}'`));
    await frame.migration({ up: [step], down: [] }).up(queryInterface());
    expect(await nameOf()).toBe('after');
    expect(await forced()).toEqual([]);
  });

  it('a failure inside rolls the data and FORCE back', async () => {
    const step = (q: Run): Promise<void> =>
      frame.withoutForce(q, ['orgs', 'checks'], async (run) => {
        await run(`UPDATE public.orgs SET name = 'broken'`);
        await run('SELECT 1 / 0');
      });
    await failure(() => frame.migration({ up: [step], down: [] }).up(queryInterface()));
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
    await frame.migration({ up: [step], down: [] }).up(queryInterface());
    expect(await waited).toBe('after');
  });

  it('a wrong or unprotected table name is refused', async () => {
    for (const table of ['"x"', 'orgs; DROP TABLE users', 'Orgs']) {
      await expect(frame.migration({ up: [(q) => frame.withoutForce(q, [table], () => Promise.resolve())], down: [] }).up(queryInterface())).rejects.toThrow(/invalid table name/);
    }
  });
});

describe('sequelize-cli without a URL', () => {
  const run = (args: string[]) => {
    const bin = path.join(path.dirname(load.resolve('sequelize-cli/package.json', { paths: [PACKAGE] })), 'lib', 'sequelize');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|DATABASE_|VITEST|NODE_ENV$)/.test(key)));
    return spawnSync(process.execPath, [bin, ...args], { cwd: PACKAGE, encoding: 'utf8', env });
  };

  it.each([[['db:migrate']], [['db:migrate:undo:all']], [['db:seed:all']], [['--', 'db:migrate']]])('%j does not connect', async (args) => {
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

describe('seeders', () => {
  let app: pg.Client;
  const org = '01900000-0000-7000-8000-000000000001';
  const development = { NODE_ENV: 'development' };

  beforeAll(async () => {
    // Companies of other test files would make the seeder refuse (tested below): start from an empty schema.
    cliOk(MAIN, 'db:migrate:undo:all');
    cliOk(MAIN, 'db:migrate');
    app = await connect('dozor_app');
  });
  afterAll(async () => {
    await app.end();
    cliOk(MAIN, 'db:migrate:undo:all');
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
    cliOk(MAIN, 'db:seed:undo:all', development);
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
