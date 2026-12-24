// The models are equal to the database: every table, column, type, nullability, default and closed list, in both directions.
import { type DataType, DataTypes, Model, type ModelStatic } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ACCESS, COLUMN_VALUES, FILLED_BY_DATABASE } from './areas.ts';
import { uuidv7 } from '../index.ts';
import type { CoreModels } from '../../models/core/index.ts';
import { type App, appDatabase, type Company, connect, createAccount, createCompany, operatorDatabase, randomHash, systemDatabase } from './support.ts';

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
         FROM information_schema.columns JOIN information_schema.tables t USING (table_schema, table_name) WHERE t.table_type = 'BASE TABLE' AND table_schema = 'public' AND table_name NOT IN ('SequelizeMeta', 'migration_marks') ORDER BY 1, ordinal_position`,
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

/** The model of the same name on the instance of another client: a model works only in a scope of its own instance. */
function sameModel(models: CoreModels, model: ModelStatic<Model>): ModelStatic<Model> {
  const own = models.User.sequelize?.models[model.name];
  if (own === undefined) throw new Error(`no model ${model.name}`);
  return own;
}
/** A row in each operator table (T-197), made and read back in the scope of a new operator by dozor_operator. */
async function operatorRows(table: string, model: ModelStatic<Model>): Promise<Model[]> {
  const operator = operatorDatabase();
  try {
    const operatorId = uuidv7();
    return await operator.operator(operatorId, async (scope) => {
      await scope.query('INSERT INTO operators (id, name, credential_hash) VALUES ($1, $2, $3)', [operatorId, 'models', randomHash()]);
      await scope.query('INSERT INTO operator_audit_log (id, operator_id, action, object_type, org_id, diff) VALUES ($1, $2, $3, $4, $5, $6)', [
        uuidv7(),
        operatorId,
        'org.flag',
        'org',
        company.orgId,
        JSON.stringify({ flag: 'port_scan' }),
      ]);
      // one flag per company and name: made once, by the test of its own table
      if (table === 'abuse_flags') {
        await scope.query('INSERT INTO abuse_flags (org_id, flag) VALUES ($1, $2)', [company.orgId, 'port_scan']);
        await scope.query('UPDATE abuse_flags SET cleared_at = now(), cleared_by = $1 WHERE org_id = $2', [operatorId, company.orgId]);
      }
      const where = table === 'operators' ? { id: operatorId } : table === 'abuse_flags' ? { orgId: company.orgId } : { operatorId };
      return sameModel(scope.models, model).findAll({ where, transaction: scope.transaction });
    });
  } finally {
    await operator.close();
  }
}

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
    [DataTypes.SMALLINT, 'int2'],
    [DataTypes.DECIMAL, 'numeric'],
    [DataTypes.DOUBLE, 'float8'],
    [DataTypes.REAL, 'float4'],
    [DataTypes.TIME, 'time'],
    [DataTypes.DATEONLY, 'date'],
    [DataTypes.CIDR, 'cidr'],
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
    expect(Object.keys(ACCESS.tables).sort()).toEqual(tables);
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
    if (column.default?.startsWith('nextval(') === true) {
      expect(definition.autoIncrement).toBe(true);
      expect(definition.defaultValue).toBeUndefined();
      return;
    }
    expect(column.default).not.toBe('now()');
    // 0004-23 moved schedule_overrides.created_at to the actual clock time (clock_timestamp()); both forms are filled by the database.
    const filled =
      column.default === "date_trunc('milliseconds'::text, now())" ||
      column.default === "date_trunc('milliseconds'::text, clock_timestamp())";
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
    const policies = Object.values(ACCESS.tables[table]?.policies ?? {});
    if (ACCESS.withoutRls[table] !== undefined) {
      await expect(db.tenant(company.orgId, read)).rejects.toMatchObject({ code: 'permission_denied' });
      return;
    }
    let rows: Model[];
    if (ACCESS.tables[table]?.app.select === undefined) {
      // T-197: the operator tables and org_signups are not readable by the app at all.
      await expect(db.tenant(company.orgId, read)).rejects.toMatchObject({ code: 'permission_denied' });
      if (table === 'org_signups') {
        // Nobody reads the address but the aggregates of dozor_stats; the janitor reads the two columns it needs.
        const system = systemDatabase();
        try {
          const seen = await system.system(({ models: m, transaction }) => sameModel(m, model).findAll({ attributes: ['orgId', 'createdAt'], where: { orgId: company.orgId }, transaction }));
          expect(seen.map((row) => row.get('createdAt'))).toEqual([expect.any(Date)]);
          await expect(system.system(({ models: m, transaction }) => sameModel(m, model).findAll({ transaction }))).rejects.toMatchObject({ code: 'permission_denied' });
        } finally {
          await system.close();
        }
        return;
      }
      rows = await operatorRows(table, model);
    } else {
      const ofCompany = policies.find((p) => p.command === 'ALL' || p.command === 'INSERT')?.settings[0] === 'app.org_id';
      rows = ofCompany ? await db.tenant(company.orgId, read) : await db.user(company.owner.userId, read);
    }
    expect(rows.length).toBeGreaterThan(0);
    for (const [name, definition] of attributes) {
      if (definition.allowNull === false || definition.type === DataTypes.DATE) {
        // NOT NULL columns have a value, not only a property.
        const nullable = columns.find((c) => c.table === table && c.column === definition.field)?.nullable;
        if (nullable === false) expect(rows[0]?.get(name) ?? null, name).not.toBeNull();
        else expect(rows[0]?.get(name), name).not.toBeUndefined();
      }
      if (udt(definition.type) === 'bytea' && definition.allowNull === false) expect(rows[0]?.get(name)).toBeInstanceOf(Buffer);
      if (udt(definition.type).startsWith('_') && definition.allowNull === false) expect(Array.isArray(rows[0]?.get(name))).toBe(true);
      if (udt(definition.type) === 'timestamptz' && rows[0]?.get(name) !== null) expect(rows[0]?.get(name)).toBeInstanceOf(Date);
      // The plain form of a row has no hash, MAC or envelope.
      if (/_(?:hash|enc|mac)$|^response_body$/.test(definition.field ?? '')) expect(rows[0]?.toJSON()).not.toHaveProperty(name);
      else expect(rows[0]?.toJSON()).toHaveProperty(name);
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
    expect([...new Set(valuesOf(def?.def ?? ''))].sort()).toEqual([...values].sort());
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

describe('times', () => {
  it('have milliseconds: what JavaScript reads finds the row again, and a page goes on exactly behind it', async () => {
    const entry = (n: number) => ({ orgId: company.orgId, actorType: 'system' as const, action: `page.${n}`, objectType: 'x', source: 'api' as const });
    for (let n = 0; n < 30; n += 1) await db.tenant(company.orgId, ({ models: m, transaction }) => m.AuditLog.create(entry(n), { transaction }));
    const all = await db.tenant(company.orgId, ({ models: m, transaction }) => m.AuditLog.findAll({ order: [['at', 'DESC'], ['id', 'DESC']], transaction }));
    const seen: string[] = [];
    let cursor: { at: Date; id: string } | null = null;
    for (;;) {
      const after: { at: Date; id: string } | null = cursor;
      const page: Record<string, unknown>[] = await db.tenant(company.orgId, ({ query }) =>
        after === null
          ? query('SELECT id, at FROM audit_log ORDER BY at DESC, id DESC LIMIT 3')
          : query('SELECT id, at FROM audit_log WHERE (at, id) < ($1, $2) ORDER BY at DESC, id DESC LIMIT 3', [after.at, after.id]),
      );
      const last = page.at(-1);
      if (last === undefined) break;
      seen.push(...page.map((row) => String(row.id)));
      cursor = { at: last.at as Date, id: String(last.id) };
    }
    expect(seen).toEqual(all.map((row) => row.id));
    const [first] = all;
    const found = await db.tenant(company.orgId, ({ models: m, transaction }) => m.AuditLog.findOne({ where: { at: first?.at ?? '', id: first?.id ?? '' }, transaction }));
    expect(found?.id).toBe(first?.id);
  });

  it('updated_at is equal to what was read, and never in the future', async () => {
    await db.tenant(company.orgId, async ({ models: m, transaction, query }) => {
      await m.Org.update({ name: 'Renamed' }, { where: {}, transaction });
      const org = await m.Org.findOne({ transaction });
      expect(await m.Org.count({ where: { updatedAt: org?.updatedAt ?? '' }, transaction })).toBe(1);
      const [row] = await query('SELECT updated_at <= now() AS past, created_at <= now() AS before FROM orgs');
      expect(row).toEqual({ past: true, before: true });
    });
  });
});
