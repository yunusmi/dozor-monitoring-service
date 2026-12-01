// The models are equal to the database: every table, column, type, nullability, default and closed list, in both directions.
import { type DataType, DataTypes, Model, type ModelStatic } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { access } from '../../models/core/access.ts';
import { COLUMN_VALUES, FILLED_BY_DATABASE } from '../../models/core/index.ts';
import { type App, appDatabase, type Company, connect, createAccount, createCompany } from './support.ts';

interface Column {
  table: string;
  column: string;
  type: string;
  nullable: boolean;
  default: string | null;
}

// Models are collected when the file is loaded, so that every one of them is a test of its own. No connection is made by that.
const db: App = appDatabase();
const models: [string, ModelStatic<Model>][] = Object.entries(db.models.User.sequelize?.models ?? {});

let owner: pg.Client;
let columns: Column[];
let checks: { table: string; def: string }[];
let company: Company;

beforeAll(async () => {
  owner = await connect('dozor_owner');
  columns = (
    await owner.query<Column>(
      `SELECT table_name::text AS table, column_name::text AS column, udt_name::text AS type, is_nullable = 'YES' AS nullable, column_default::text AS default
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'SequelizeMeta' ORDER BY 1, ordinal_position`,
    )
  ).rows;
  checks = (
    await owner.query<{ table: string; def: string }>(
      `SELECT conrelid::regclass::text AS table, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'c' AND connamespace = 'public'::regnamespace`,
    )
  ).rows;
  company = await createCompany(db);
});
afterAll(async () => {
  await owner.end();
  await db.close();
});

/** udt_name of a Sequelize type. */
function udt(type: DataType): string {
  if (type instanceof DataTypes.ARRAY) {
    const inner: unknown = Reflect.get(type, 'type');
    return `_${udt(inner as DataType)}`;
  }
  const pairs: [unknown, string][] = [
    [DataTypes.UUID, 'uuid'],
    [DataTypes.CITEXT, 'citext'],
    [DataTypes.TEXT, 'text'],
    [DataTypes.BOOLEAN, 'bool'],
    [DataTypes.BIGINT, 'int8'],
    [DataTypes.INTEGER, 'int4'],
    [DataTypes.DATE, 'timestamptz'],
    [DataTypes.JSONB, 'jsonb'],
    [DataTypes.BLOB, 'bytea'],
    [DataTypes.INET, 'inet'],
  ];
  const key: unknown = Reflect.get(type as object, 'key');
  for (const [known, name] of pairs) if (Reflect.get(known as object, 'key') === key) return name;
  return `unknown ${String(key)}`;
}

/** The default of a model as Postgres prints it. */
function printedDefault(value: unknown): string | null {
  if (value === undefined || typeof value === 'function') return null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return `'${value}'::text`;
  if (Array.isArray(value) && value.length === 0) return "'{}'";
  return `unknown ${JSON.stringify(value)}`;
}

describe('tables', () => {
  it('every table has exactly one model and one entry in the matrix', () => {
    const tables = [...new Set(columns.map((c) => c.table))].sort();
    expect(models.map(([, model]) => String(model.getTableName() instanceof Object ? Reflect.get(model.getTableName() as object, 'tableName') : model.getTableName())).sort()).toEqual(tables);
    expect(Object.keys(access.tables).sort()).toEqual(tables);
  });
});

describe.each(models)('%s', (_name, model) => {
  const table = model.tableName;
  const attributes = Object.entries(model.getAttributes());

  it('has the columns of the table, no more and no less', () => {
    const own = columns.filter((c) => c.table === table).map((c) => c.column);
    expect(attributes.map(([, a]) => a.field ?? '').sort()).toEqual([...own].sort());
  });

  it.each(attributes)('%s', (attribute, definition) => {
    const column = columns.find((c) => c.table === table && c.column === definition.field);
    if (column === undefined) throw new Error('no column');
    expect(attribute.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)).toBe(column.column);
    expect(udt(definition.type)).toBe(column.type);
    const filled = column.default === 'now()';
    if (filled) {
      expect(FILLED_BY_DATABASE).toContain(column.column);
      expect(column.nullable).toBe(false);
      expect(definition.defaultValue).toBeUndefined();
      return;
    }
    expect(definition.allowNull).toBe(column.nullable);
    const expected = printedDefault(definition.defaultValue);
    if (expected === "'{}'") expect(column.default).toMatch(/^'\{\}'::(?:text|uuid)\[\]$/);
    else expect(column.default).toBe(expected);
  });

  it('reads every attribute of an instance: no own property shadows one', () => {
    const values = Object.fromEntries(attributes.map(([name], i) => [name, `v${i}`]));
    const instance = model.build(values, { isNewRecord: false, raw: true });
    for (const [name] of attributes) {
      expect(Object.hasOwn(instance, name), name).toBe(false);
      expect(Reflect.get(instance, name), name).toBe(values[name]);
    }
    const fresh: object = Reflect.construct(model, []) as object;
    for (const [name] of attributes) expect(Object.hasOwn(fresh, name), name).toBe(false);
  });

  it('is written directly on Model, without timestamps, versions and paranoid deletes', () => {
    expect(Object.getPrototypeOf(model)).toBe(Model);
    expect(model.options.timestamps).toBe(false);
    expect(model.options.version ?? false).toBe(false);
    expect(model.options.paranoid ?? false).toBe(false);
  });

  it('can be read back by the app', async () => {
    const read = async (scope: Parameters<Parameters<App['tenant']>[2]>[0] | Parameters<Parameters<App['user']>[1]>[0]) =>
      model.findAll({ transaction: scope.transaction });
    const rows = access.tables[table]?.policies.self === undefined && table !== 'account_audit_log'
      ? await db.tenant(company.orgId, read)
      : await db.user(company.owner.userId, read);
    expect(rows.length).toBeGreaterThan(0);
    for (const [name, definition] of attributes) {
      if (definition.allowNull === false || definition.type === DataTypes.DATE) {
        expect(rows[0]?.get(name), name).not.toBeUndefined();
      }
      if (udt(definition.type) === 'bytea' && definition.allowNull === false) expect(rows[0]?.get(name)).toBeInstanceOf(Buffer);
      if (udt(definition.type).startsWith('_') && definition.allowNull === false) expect(Array.isArray(rows[0]?.get(name))).toBe(true);
      if (udt(definition.type) === 'timestamptz' && rows[0]?.get(name) !== null) expect(rows[0]?.get(name)).toBeInstanceOf(Date);
    }
  });
});

describe('closed lists', () => {
  const valuesOf = (def: string): string[] => [...def.matchAll(/'([^']+)'::text/g)].map((m) => m[1] ?? '');

  it.each(Object.entries(COLUMN_VALUES))('%s', (path, values) => {
    const [table, column] = path.split('.');
    const def = checks.find(
      (c) => c.table === table && new RegExp(`^CHECK \\(\\(+(?:cardinality.*)?\\(*${column} (?:= ANY|<@)|^CHECK \\(\\(${column} = '|${column} <@ ARRAY`).test(c.def),
    );
    expect(def?.def, path).toBeDefined();
    expect(valuesOf(def?.def ?? '').filter((v) => v !== '').sort()).toEqual([...values].sort());
  });

  it('every CHECK that lists values of one column is in the list', () => {
    const inDatabase = checks
      .map((c) => ({ table: c.table, column: /^CHECK \(\((\w+) = (?:ANY \(ARRAY\[|'\w+'::text\)\)$)/.exec(c.def)?.[1] }))
      .filter((c) => c.column !== undefined)
      .map((c) => `${c.table}.${c.column}`);
    expect(inDatabase.length).toBeGreaterThan(15);
    expect(Object.keys(COLUMN_VALUES)).toEqual(expect.arrayContaining(inDatabase));
  });
});

describe('what the database fills', () => {
  it('created_at and updated_at are its own time, updated_at moves with a change', async () => {
    const account = await createAccount(db);
    await db.user(account.userId, async ({ models: m, transaction }) => {
      const user = await m.User.findOne({ where: { id: account.userId }, transaction });
      if (user === null) throw new Error('no user');
      expect(user.createdAt).toBeInstanceOf(Date);
      expect(user.updatedAt.getTime()).toBe(user.createdAt.getTime());
    });
    await db.user(account.userId, async ({ models: m, transaction }) => {
      await m.User.update({ name: 'Other' }, { where: {}, transaction });
      const user = await m.User.findOne({ transaction });
      expect(user?.name).toBe('Other');
      expect(user?.updatedAt.getTime()).toBeGreaterThan(user?.createdAt.getTime() ?? Infinity);
    });
  });

  it('the row returned by create has them', async () => {
    const entry = await db.tenant(company.orgId, ({ models: m, transaction }) =>
      m.AuditLog.create({ orgId: company.orgId, actorType: 'system', action: 'x', objectType: 'y', source: 'api' }, { transaction }),
    );
    expect(entry.at).toBeInstanceOf(Date);
  });

  it('a table that is created wrong is not repaired: sync does not exist', async () => {
    for (const [, model] of models) await expect(model.sync()).rejects.toMatchObject({ code: 'outside_scope' });
  });
});
