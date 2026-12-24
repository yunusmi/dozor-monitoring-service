import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { inspect } from 'node:util';
import * as contracts from '@dozor/contracts/common';
import { OAUTH_PROVIDERS as CONTRACT_OAUTH } from '@dozor/contracts/auth';
import { AUDIT_ACTOR_TYPES as CONTRACT_ACTORS } from '@dozor/contracts/orgs';
import { SECRET_TYPES as CONTRACT_SECRETS } from '@dozor/contracts/secrets';
import { MANAGED_BY as CONTRACT_MANAGED, SERVICE_DEP_SOURCES } from '@dozor/contracts/services';
import { Model, type ModelStatic } from 'sequelize';
import { afterAll, describe, expect, it } from 'vitest';
import { createAppDatabase } from '../../client/index.ts';
import { AREAS, loadMigration, migrationFiles, migrationHash } from '../../client/integration/areas.ts';
import { access } from './access.ts';
import { defineCoreModels, fromEnvScope, StoredAccessError, toEnvScope } from './index.ts';
import * as values from './values.ts';

const loadCommon = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const read = (...parts: string[]): string => readFileSync(path.join(ROOT, ...parts), 'utf8');

// Nothing connects: a connection is made by the first scope only.
const db = createAppDatabase(
  {
    host: '127.0.0.1',
    port: 1,
    user: 'nobody',
    password: 'x',
    database: 'none',
    tls: false,
    poolMax: 1,
    acquireTimeoutMs: 1000,
    connectTimeoutMs: 1000,
    scopeTimeoutMs: 1000,
    applicationName: 'unit',
  },
  defineCoreModels,
);
afterAll(async () => {
  await db.close();
});

describe('closed lists are those of the contracts', () => {
  it.each<[string, readonly string[], readonly string[]]>([
    ['regions', values.REGIONS, contracts.REGIONS],
    ['roles', values.ROLES, contracts.ROLES],
    ['severities', values.SEVERITIES, contracts.SEVERITIES],
    ['audit sources', values.AUDIT_SOURCES, contracts.AUDIT_SOURCES],
    ['audit actors', values.AUDIT_ACTOR_TYPES, CONTRACT_ACTORS],
    ['cloud locations', values.CLOUD_LOCATIONS, contracts.CLOUD_REGIONS],
    ['check kinds', values.CHECK_KINDS, contracts.CHECK_KINDS],
    ['service types', values.SERVICE_TYPES, contracts.SERVICE_TYPES],
    ['token scopes', values.API_TOKEN_SCOPES, contracts.API_TOKEN_SCOPES],
    ['agent statuses', values.AGENT_STATUSES, contracts.AGENT_STATUSES],
    ['secret types', values.SECRET_TYPES, CONTRACT_SECRETS],
    ['dependency sources', values.DEP_SOURCES, SERVICE_DEP_SOURCES],
    ['managed by', values.MANAGED_BY, CONTRACT_MANAGED],
    ['OAuth providers', values.OAUTH_PROVIDERS, CONTRACT_OAUTH],
  ])('%s', (_name, ours, theirs) => {
    expect([...ours].sort()).toEqual([...theirs].sort());
  });

  it('audit sources are those of Q-62 answer 5: the clients, the API, telegram, push and the worker (system)', () => {
    expect([...values.AUDIT_SOURCES]).toEqual(['web', 'ios', 'android', 'api', 'telegram', 'push', 'system']);
  });
});

describe('0003-99: the source checks of both audit tables', () => {
  const file = '0003-99-audit-sources.cjs';
  const listed = (step: unknown, table: string): string[][] => {
    const text = String(step);
    const found = [...text.matchAll(new RegExp(`ADD CONSTRAINT ${table}_source_check CHECK \\(source IN \\(([^)]*)\\)\\)`, 'g'))];
    return found.map((match) => [...(match[1] ?? '').matchAll(/'([a-z]+)'/g)].map((value) => value[1] ?? ''));
  };

  it('up allows exactly AUDIT_SOURCES in audit_log and account_audit_log', () => {
    const { up } = loadMigration(file).steps;
    for (const table of ['audit_log', 'account_audit_log']) expect(up.flatMap((step) => listed(step, table))).toEqual([[...values.AUDIT_SOURCES]]);
  });

  /** Runs the steps of down against a recording stand-in of the database; `newer` says which tables hold an entry with a new source. */
  const runDown = async (newer: readonly string[]): Promise<string[]> => {
    const sql: string[] = [];
    const q = (text: string): Promise<unknown[][]> => {
      sql.push(text);
      if (text.includes('relforcerowsecurity')) return Promise.resolve([[{ f: true }]]);
      const table = /FROM public\.(\w+) WHERE source NOT IN/.exec(text)?.[1];
      return Promise.resolve(table === undefined ? [[]] : [[{ newer: newer.includes(table) }]]);
    };
    for (const step of loadMigration(file).steps.down) {
      if (typeof step === 'function') await (step as (run: typeof q) => Promise<void>)(q);
      else sql.push(String(step));
    }
    return sql;
  };
  const OLD = ['web', 'ios', 'android', 'api'];

  it('down restores the lists of 0001-01 and 0001-02 exactly when no entry carries a new source', async () => {
    const sql = await runDown([]);
    for (const table of ['audit_log', 'account_audit_log']) {
      expect(sql.flatMap((step) => listed(step, table))).toEqual([OLD]);
      const created = table === 'audit_log' ? read('migrations', '0001-02-company.cjs') : read('migrations', '0001-01-identity.cjs');
      expect(created).toContain(`CONSTRAINT ${table}_source_check CHECK (source IN ('web', 'ios', 'android', 'api'))`);
    }
    expect(sql.join('\n')).not.toContain('NOT VALID');
    // FORCE is lifted only around the reads and back on both tables at the end
    expect(sql.filter((s) => /FORCE ROW LEVEL SECURITY/.test(s)).slice(-2)).toEqual([
      'ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY',
      'ALTER TABLE public.account_audit_log FORCE ROW LEVEL SECURITY',
    ]);
  });

  it('down never rewrites or deletes the audit: a table with entries of a new source gets the old check NOT VALID, the other one valid', async () => {
    const sql = await runDown(['audit_log']);
    expect(sql.join('\n')).not.toMatch(/\b(?:UPDATE|DELETE|TRUNCATE)\b/);
    const alter = (table: string): string | undefined => sql.find((s) => s.includes(`ADD CONSTRAINT ${table}_source_check`));
    expect(alter('audit_log')).toMatch(/\)\) NOT VALID;$/);
    expect(alter('account_audit_log')).not.toContain('NOT VALID');
    for (const table of ['audit_log', 'account_audit_log']) expect(sql.flatMap((step) => listed(step, table))).toEqual([OLD]);
    expect((await runDown(['audit_log', 'account_audit_log'])).filter((s) => s.includes('NOT VALID'))).toHaveLength(2);
  });
});

describe('models', () => {
  const models: [string, ModelStatic<Model>][] = Object.entries(db.models.User.sequelize?.models ?? {});

  it.each(models)('%s is a direct class of Model and shadows no attribute', (name, model) => {
    expect(model.name).toBe(name);
    expect(Object.getPrototypeOf(model)).toBe(Model);
    const instance: object = Reflect.construct(model, []) as object;
    for (const attribute of Object.keys(model.getAttributes())) expect(Object.hasOwn(instance, attribute), attribute).toBe(false);
  });

  it('every table of the matrix has one', () => {
    expect(models.map(([, model]) => model.tableName).sort()).toEqual(Object.keys(access.tables).sort());
  });

  it('ids are UUID v7 made by the application, and differ', () => {
    const [first, second] = [db.models.Service.build({ orgId: '', name: 'x', type: 'http' }), db.models.Service.build({ orgId: '', name: 'x', type: 'http' })];
    expect(first.id).toMatch(/^[0-9a-f-]{14}7/);
    expect(first.id).not.toBe(second.id);
  });

  it('the list defaults are not shared between instances', () => {
    const [first, second] = [db.models.Secret.build({ orgId: '', name: 'x', type: 'token' }), db.models.Secret.build({ orgId: '', name: 'x', type: 'token' })];
    first.usedBy.push('x');
    expect(second.usedBy).toEqual([]);
  });

  it.each(models)('%s prints no hash, MAC or envelope', (_name, model) => {
    const attributes = Object.entries(model.getAttributes());
    const secret = attributes.filter(([, a]) => /_(?:hash|enc|mac)$|^response_body$/.test(a.field ?? '')).map(([name]) => name);
    const instance = model.build(Object.fromEntries(attributes.map(([name]) => [name, `value-of-${name}`])), { raw: true });
    const plain: unknown = instance.toJSON();
    expect(Object.keys(plain as object).sort()).toEqual(attributes.map(([name]) => name).filter((name) => !secret.includes(name)).sort());
    for (const text of [JSON.stringify(instance), JSON.stringify([{ instance }]), inspect(instance), inspect({ instance }, { depth: 5 })]) {
      for (const name of secret) expect(text).not.toContain(`value-of-${name}`);
      expect(text).toContain('value-of-');
    }
    // Reading by name still works: the code that checks a hash needs it.
    for (const name of secret) expect(instance.get(name)).toBe(`value-of-${name}`);
  });

  it('a hash under the name of its column or an alias is left out as well', () => {
    const instance = db.models.Agent.build({ orgId: '', name: 'x', tokenHash: Buffer.alloc(32), envIds: [] });
    Reflect.apply(Reflect.get(instance, 'setDataValue') as () => void, instance, ['token_hash', 'plain']);
    expect(JSON.stringify(instance)).not.toContain('plain');
    expect(inspect(instance)).not.toContain('plain');
  });

  it('toJSON is a copy: changing it does not change the row', () => {
    const instance = db.models.Agent.build({ orgId: '', name: 'x', tokenHash: Buffer.alloc(32), envIds: ['a'] });
    (instance.toJSON() as { envIds: string[] }).envIds.push('b');
    expect(instance.envIds).toEqual(['a']);
  });

  it('sync never runs', async () => {
    for (const [, model] of models) await expect(model.sync()).rejects.toMatchObject({ code: 'outside_scope' });
  });
});

describe('sources', () => {
  const sources = (dir: string): string[] =>
    readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name) && !/\.(?:test|integration)\.ts$/.test(entry.name))
      .map((entry) => path.join(entry.parentPath, entry.name));

  it('nothing calls sync, alters tables from models, or uses CLS', () => {
    const files = [...sources('src'), ...sources('migrations'), ...sources('seeders'), ...sources('config')];
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/[.]sync[(]|alter: true|force: true|useCLS[(]|createTable[(]|addColumn[(]/);
      // The reporter of the test run may print.
      if (!file.endsWith('vitest.integration.mjs')) expect(text, file).not.toMatch(/console[.]/);
    }
  });

  it('every file in migrations/ and seeders/ is .cjs with up and down, a migration under its own name', () => {
    for (const dir of ['migrations', 'seeders']) {
      const entries = readdirSync(path.join(ROOT, dir), { withFileTypes: true });
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(entry.isFile()).toBe(true);
        expect(entry.name).toMatch(/^\d{4}[a-z0-9-]*\.cjs$/);
        const module = loadCommon(path.join(ROOT, dir, entry.name)) as Record<string, unknown>;
        expect([typeof module.up, typeof module.down]).toEqual(['function', 'function']);
        if (dir === 'migrations') expect(`${String(module.name)}.cjs`).toBe(entry.name);
      }
    }
  });

  it.each(migrationFiles())('%s runs exactly what was recorded, also after a change of a shared helper', (file) => {
    expect(AREAS.filter(({ area }) => area.migrations[file] !== undefined)).toHaveLength(1);
    expect(AREAS.map(({ area }) => area.migrations[file])).toContain(migrationHash(file));
  });

  it('every recorded migration exists', () => {
    expect(AREAS.flatMap(({ area }) => Object.keys(area.migrations)).sort()).toEqual(migrationFiles());
  });

  it('a migration never lists a table without its schema, and every step is text or a function', () => {
    for (const file of migrationFiles()) {
      const { up, down } = loadMigration(file).steps;
      for (const step of [...up, ...down]) expect(['string', 'function']).toContain(typeof step);
      expect(down.length).toBeGreaterThan(0);
    }
  });

  it('migrations grant to the product roles only, set no default privileges and create no extension, role or undeclared SECURITY DEFINER', () => {
    // dozor_operator and dozor_stats since T-197 (Q-98); SECURITY DEFINER only in the reviewed aggregate functions of 0004-25.
    const grantees = ['dozor_app', 'dozor_system', 'dozor_operator', 'dozor_stats'];
    const definers = ['0004-25-operator-stats.cjs'];
    for (const file of readdirSync(path.join(ROOT, 'migrations'))) {
      const text = read('migrations', file);
      expect(text, file).not.toMatch(/DEFAULT PRIVILEGES|CREATE EXTENSION|CREATE ROLE|ALTER ROLE|GRANT ALL|TO PUBLIC/);
      if (!definers.includes(file)) expect(text, file).not.toMatch(/SECURITY DEFINER/);
      for (const match of text.matchAll(/GRANT\b[^;]*?\bTO (\w+(?:, \w+)*);/g)) {
        for (const role of (match[1] ?? '').split(', ')) expect(grantees, file).toContain(role);
      }
    }
  });

  it('the config file of sequelize-cli has no connection', () => {
    expect(read('config', 'config.cjs')).toMatch(/^'use strict';\n(?:\/\/.*\n)+throw new Error/);
    expect(read('.sequelizerc')).not.toMatch(/password|postgres|127[.]0[.]0[.]1/i);
  });
});

describe('access scope', () => {
  it('null only for the marker "all", exactly', () => {
    expect(toEnvScope({ scopeKind: 'all', envScope: [] })).toBeNull();
    expect(toEnvScope({ scopeKind: 'list', envScope: [] })).toEqual([]);
    expect(toEnvScope({ scopeKind: 'list', envScope: ['a'] })).toEqual(['a']);
  });

  it.each([
    [undefined, undefined],
    [null, null],
    [null, []],
    ['all', null],
    ['all', undefined],
    ['all', ['a']],
    ['ALL', []],
    ['', []],
    [true, []],
    ['list', null],
    ['list', undefined],
    ['list', 'a'],
    ['list', [null]],
    ['list', ['']],
    ['list', [1]],
    ['list', {}],
    [undefined, []],
  ])('(%j, %j) is refused', (scopeKind, envScope) => {
    expect(() => toEnvScope({ scopeKind, envScope })).toThrow(StoredAccessError);
  });

  it('there and back', () => {
    for (const scope of [null, [], ['a'], ['a', 'b']]) expect(toEnvScope(fromEnvScope(scope))).toEqual(scope);
    const given = ['a'];
    expect(fromEnvScope(given).envScope).not.toBe(given);
  });

  it.each([undefined, 'a', 0, {}])('%j is not a scope to store', (scope) => {
    expect(() => Reflect.apply(fromEnvScope, undefined, [scope]) as unknown).toThrow();
  });
});
