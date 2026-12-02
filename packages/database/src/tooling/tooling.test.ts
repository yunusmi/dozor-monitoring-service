// Tests of the db:* guard (vitest.workspace.ts) and of the lint rules for models, migrations and seeders (eslint.config.mjs).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Linter } from 'eslint';
import { afterAll, describe, expect, test } from 'vitest';
import { badMigrationFiles, sequelizeChildEnv, sequelizeCommand, sequelizeConnection } from '../../../../vitest.workspace.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..', '..');
const okUrl = 'postgresql://dozor_owner:dev-only-owner@127.0.0.1:54329/dozor';
const temp: string[] = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

describe('db:* connection (S1)', () => {
  test('a local URL is judged and decoded once', () => {
    const result = sequelizeConnection({ DATABASE_MIGRATION_URL: 'postgres://u%40x:p%40ss%2Fw%24@localhost:5433/db%2D1' });
    expect(result).toEqual({
      connection: { host: 'localhost', port: 5433, user: 'u@x', password: 'p@ss/w$', database: 'db-1' },
    });
    expect(sequelizeConnection({ DATABASE_MIGRATION_URL: okUrl })).toMatchObject({
      connection: { host: '127.0.0.1', port: 54329 },
    });
    expect(sequelizeConnection({ DATABASE_MIGRATION_URL: 'postgres://u:p@[::1]/d' })).toMatchObject({
      connection: { host: '::1', port: 5432 },
    });
    expect(sequelizeConnection({ DATABASE_MIGRATION_URL: 'postgres://u:p@postgres/d', NODE_ENV: 'development' })).toMatchObject({
      connection: { host: 'postgres' },
    });
  });

  test.each([
    ['production', 'postgres://u:p@localhost/d', 'production'],
    ['unset', undefined, undefined],
    ['remote host', 'postgres://u:p@remote.example/d', undefined],
    ['dotless remote name', 'postgres://u:p@remotehost/d', undefined],
    ['IPv6', 'postgres://u:p@[2001:db8::10]/d', undefined],
    ['IPv4-mapped IPv6', 'postgres://u:p@[::ffff:c633:6407]/d', undefined],
    ['integer IP', 'postgres://u:p@3325256711/d', undefined],
    ['backslash trick', 'postgres://u:pw@remote.example\\@localhost/d', undefined],
    ['empty host', 'postgres:///d', undefined],
    ['empty host, one slash', 'postgres:/d', undefined],
    ['percent-encoded host', 'postgres://u:p@remote%2Eexample/d', undefined],
    ['query host', 'postgres://u:p@localhost/d?host=remote.example', undefined],
    ['fragment', 'postgres://u:p@localhost/d#x', undefined],
    ['no database', 'postgres://u:p@localhost', undefined],
    ['empty database', 'postgres://u:p@localhost/', undefined],
    ['no user', 'postgres://localhost/d', undefined],
    ['other scheme', 'mysql://u:p@localhost/d', undefined],
    ['space', 'postgres://u:p@localhost/d x', undefined],
    ['broken percent', 'postgres://u:p%zz@localhost/d', undefined],
  ])('%s is refused', (_name, url, nodeEnv) => {
    const env: Record<string, string | undefined> = { DATABASE_MIGRATION_URL: url };
    if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
    expect(sequelizeConnection(env)).toHaveProperty('refusal');
  });

  test('only the fixed commands without extra arguments, a bare -- included', () => {
    expect(sequelizeCommand(['db:migrate'])).toEqual({ command: 'db:migrate' });
    for (const args of [
      [],
      ['db:migrate', '--'],
      ['db:migrate', '--url', 'x'],
      ['--', 'db:migrate'],
      ['db:drop'],
      ['db:migrate', '--no-url'],
    ]) {
      expect(sequelizeCommand(args)).toHaveProperty('refusal');
    }
  });

  test('the child gets no PG* and no DATABASE_* variables', () => {
    const connection = { host: 'localhost', port: 1, user: 'u', password: 'p', database: 'd' };
    const env = sequelizeChildEnv(
      {
        PATH: 'x',
        PGHOST: 'remote',
        pgpassword: 'x',
        PGOPTIONS: '-c x',
        DATABASE_URL: 'postgres://x',
        DATABASE_MIGRATION_URL: okUrl,
        KEEP: '1',
      },
      connection,
      'pg-path',
    );
    expect(Object.keys(env).filter((key) => /^(PG|DATABASE_)/i.test(key))).toEqual([]);
    expect(env).toMatchObject({ KEEP: '1', PATH: 'x', DOZOR_SEQ_HOST: 'localhost', DOZOR_SEQ_PG: 'pg-path' });
  });
});

describe('db:* output never shows the password (S2)', () => {
  test('a real sequelize-cli run against a dead local port prints no password and no URL', () => {
    const script = join(repo, 'vitest.workspace.ts');
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', script, 'sequelize', 'db:migrate:status'],
      {
        cwd: join(repo, 'packages', 'database'),
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'development',
          DATABASE_MIGRATION_URL: 'postgres://u:p%40ss%2Fw%24@127.0.0.1:1/d',
          PGHOST: 'remote.example',
        },
        timeout: 60_000,
      },
    );
    const output = `${run.stdout}\n${run.stderr}`;
    expect(run.status).not.toBe(0);
    expect(output).toMatch(/ECONNREFUSED|connect/i);
    for (const secret of ['p%40ss', 'p@ss', 'ss/w', 'w$', 'w%24', 'Parsed url', 'Error parsing url', 'remote.example']) {
      expect(output).not.toContain(secret);
    }
  });

  test('a refusal prints no URL either', () => {
    const script = join(repo, 'vitest.workspace.ts');
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', script, 'sequelize', 'db:migrate', '--'],
      {
        cwd: join(repo, 'packages', 'database'),
        encoding: 'utf8',
        env: { ...process.env, DATABASE_MIGRATION_URL: 'postgres://u:topsecret@db.example.com/d' },
      },
    );
    expect(run.status).toBe(1);
    expect(`${run.stdout}${run.stderr}`).not.toContain('topsecret');
  });
});

describe('migrations and seeders are .cjs (M2)', () => {
  test('a .mjs, .js or .ts migration is refused, not skipped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dozor-mig-'));
    temp.push(dir);
    mkdirSync(join(dir, 'migrations'));
    mkdirSync(join(dir, 'seeders'));
    writeFileSync(join(dir, 'migrations', '1-a.cjs'), 'module.exports = {};\n');
    expect(badMigrationFiles(dir)).toEqual([]);
    writeFileSync(join(dir, 'migrations', '2-b.mjs'), 'export {};\n');
    writeFileSync(join(dir, 'seeders', '3-c.js'), 'export {};\n');
    expect(badMigrationFiles(dir).sort()).toEqual(['migrations/2-b.mjs', 'seeders/3-c.js']);
  });

  test('lint finds an undefined variable in a migration', async () => {
    const config = (await import(pathToFileURL(join(repo, 'eslint.config.mjs')).href)) as { migrationsConfig: Linter.Config };
    const linter = new Linter({ configType: 'flat' });
    const messages = linter.verify(
      'module.exports = { async up(queryInterface) { await queryInterface.sequelize.query(sql); } };\n',
      [{ ...config.migrationsConfig, files: ['**/*.cjs'] }],
      { filename: 'm.cjs' },
    );
    expect(messages.map((message) => message.ruleId)).toEqual(['no-undef']);
    expect(
      linter.verify(
        'module.exports = { async up() { console.log(require("path").sep); } };\n',
        [{ ...config.migrationsConfig, files: ['**/*.cjs'] }],
        { filename: 'm.cjs' },
      ),
    ).toEqual([]);
  });
});

describe('models are declared only with declare fields (M1)', () => {
  async function lint(code: string): Promise<string[]> {
    const mod = (await import(pathToFileURL(join(repo, 'eslint.config.mjs')).href)) as {
      default: Linter.Config[];
      modelFields: unknown;
      modelsConfig: Linter.Config;
    };
    const parser = mod.default.find((entry) => entry.languageOptions?.parser !== undefined)?.languageOptions?.parser;
    const linter = new Linter({ configType: 'flat' });
    const config: Linter.Config = { ...mod.modelsConfig, files: ['**/*.ts'], languageOptions: { parser } };
    return linter.verify(code, [config], { filename: 'x.ts' }).map((message) => message.message);
  }
  const head = "import { Model, type CreationOptional } from 'sequelize';\n";

  test('a plain model with declare fields is clean', async () => {
    expect(
      await lint(
        `${head}export class U extends Model<object, object> {\n  declare id: CreationOptional<number>;\n  static table = 'u';\n}\n`,
      ),
    ).toEqual([]);
  });

  test.each([
    ['a field without declare', 'export class U extends Model { name!: string; }'],
    ['an initialised field', "export class U extends Model { name = 'x'; }"],
    ['a parameter property', 'export class U extends Model { constructor(private readonly x: number) { super(); } }'],
    ['a class expression', 'export const U = class extends Model { declare id: number; };'],
    [
      'an intermediate base',
      'class Base extends Model { declare id: number; }\nexport class U extends Base { declare name: string; }',
    ],
    ['a mixin', 'export class U extends mixin(Model) { declare id: number; }'],
    ['a plain class', 'export class Helper { value = 1; }'],
    ['an inline disable', '// eslint-disable-next-line\nexport class U extends Model { name!: string; }'],
  ])('%s is refused', async (_name, body) => {
    expect((await lint(head + body)).length).toBeGreaterThan(0);
  });

  test('an aliased or namespaced Model is refused', async () => {
    expect(
      (await lint("import { Model as M } from 'sequelize';\nexport class U extends M { declare id: number; }")).length,
    ).toBeGreaterThan(0);
    expect(
      (await lint("import * as s from 'sequelize';\nexport class U extends s.Model { declare id: number; }")).length,
    ).toBeGreaterThan(0);
  });
});
