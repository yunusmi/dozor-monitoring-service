// Errors of Sequelize and pg, as plain objects and errors of the same shape (sequelize is not imported).
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { redact, redactText } from './index.ts';

const S = 'Zq7xVwKfT';

/** A pg DatabaseError as Sequelize decorates it. */
function pgError(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint "users_login_key"'), {
    length: 209, severity: 'ERROR', code: '23505', detail: `Key (login)=(${S}) already exists.`, hint: undefined, position: undefined,
    where: `COPY users, line 1, column login: "${S}"`, internalQuery: `select '${S}'`, schema: 'public', table: 'users', column: undefined,
    constraint: 'users_login_key', file: 'nbtinsert.c', line: '666', routine: '_bt_check_unique',
    sql: `INSERT INTO "users" ("login","age") VALUES ($1,42);`, parameters: [S, 'x'],
  });
}

/** A model instance: getters for attributes on the prototype, the data in dataValues and _previousDataValues. */
function model(run: () => string): object {
  const proto: object = Object.defineProperty({}, 'login', { get: run, enumerable: true });
  const instance: object = Object.create(proto) as object;
  return Object.assign(instance, {
    dataValues: { login: S, name: S }, _previousDataValues: { login: S }, uniqno: 1, _changed: new Set(['login']),
    _options: { isNewRecord: true, attributes: [S] }, isNewRecord: true, [S.toLowerCase()]: S,
  });
}

function item(run: () => string): object {
  return {
    message: 'login must be unique', type: 'unique violation', path: 'login', value: S, origin: 'DB', instance: model(run),
    validatorKey: 'not_unique', validatorName: null, validatorArgs: [],
  };
}

function uniqueError(run: () => string): Error {
  const parent = pgError();
  return Object.assign(new Error('Validation error'), {
    name: 'SequelizeUniqueConstraintError', errors: [item(run)], parent, original: parent, fields: { login: S },
    sql: `INSERT INTO "users" ("login") VALUES ('${S}');`,
  });
}

/** The same content without any Error: what is left after a copy or a queue. */
function plain(error: Error): Record<string, unknown> {
  return { ...error, message: error.message, stack: error.stack };
}

const NEVER = (): string => {
  throw new Error('a getter was executed');
};

function shown(value: unknown): string {
  return JSON.stringify(redact(value)) + inspect(redact(value), { depth: 20, showHidden: true });
}

describe('Sequelize errors', () => {
  it('control: the fixtures do carry the secret', () => {
    expect(inspect(uniqueError(() => S), { depth: 20 }).includes(S)).toBe(true);
    expect(JSON.stringify(plain(pgError())).includes(S)).toBe(true);
  });

  it.each<[string, () => unknown]>([
    ['UniqueConstraintError', () => uniqueError(NEVER)],
    ['UniqueConstraintError as a plain object', () => plain(uniqueError(NEVER))],
    ['with plain parent and original', () => ({ ...plain(uniqueError(NEVER)), parent: plain(pgError()), original: plain(pgError()) })],
    ['DatabaseError', () => Object.assign(new Error('x'), { name: 'SequelizeDatabaseError', parent: pgError(), original: pgError(), sql: pgError().message, parameters: { login: S } })],
    ['pg error', pgError],
    ['pg error as a plain object', () => plain(pgError())],
    ['pg error with only detail and where under parent', () => ({ parent: { detail: `some ${S}`, where: S }, original: { detail: S, where: 'x' } })],
    ['as a cause', () => new Error('x', { cause: uniqueError(NEVER) })],
    ['in a log record', () => ({ level: 50, err: uniqueError(NEVER), req: { id: 1 } })],
    ['ValidationErrorItem', () => item(NEVER)],
    ['ValidationErrorItem without an instance', () => ({ message: 'x', path: 'login', value: S, validatorKey: 'len', validatorName: 'len' })],
    ['ValidationErrorItem in a plain list', () => ({ errors: [item(NEVER)] })],
    ['ForeignKeyConstraintError', () => Object.assign(new Error('x'), { fields: { owner: S }, table: 't', value: S, index: 'i', reltype: 'parent' })],
    ['ForeignKeyConstraintError as a plain object', () => ({ message: 'x', fields: { owner: S }, table: 't', value: S, index: 'i', reltype: 'parent' })],
    ['ExclusionConstraintError', () => Object.assign(new Error('x'), { constraint: 'c', fields: new Map([['a', S]]), table: 't' })],
    ['BulkRecordError', () => Object.assign(new Error('x'), { errors: uniqueError(NEVER), record: model(NEVER) })],
    ['AggregateError', () => new AggregateError([uniqueError(NEVER), Object.assign(new Error('x'), { record: { name: S } })], 'x')],
    ['a model', () => model(NEVER)],
    ['models in a list', () => [model(NEVER), { rows: [model(NEVER)], count: 1 }]],
    ['only _previousDataValues', () => ({ _previousDataValues: { name: S }, name: S })],
    ['replacements and bind', () => ({ replacements: { name: S }, bind: [S] })],
    ['sql with literals', () => ({ sql: `SELECT * FROM "users" WHERE "login" = '${S}' AND "x" = 'it''s ${S}'` })],
    ['sql as an object', () => ({ sql: { query: 'select $1', values: [S], bind: [S] } })],
  ])('%s', (_name, make) => {
    expect(shown(make()).includes(S)).toBe(false);
    expect(shown({ wrapped: [make()] }).includes(S)).toBe(false);
  });

  it('keeps what is needed to understand the error', () => {
    expect(redact(uniqueError(NEVER))).toMatchObject({
      name: 'SequelizeUniqueConstraintError', message: 'Validation error', fields: { login: '[redacted]' },
      sql: `INSERT INTO "users" ("login") VALUES ('[redacted]');`,
      errors: [{ message: 'login must be unique', path: 'login', value: '[redacted]', instance: '[redacted]', validatorKey: 'not_unique' }],
      parent: {
        severity: 'ERROR', code: '23505', table: 'users', constraint: 'users_login_key', detail: '[redacted]', where: '[redacted]',
        internalQuery: '[redacted]', parameters: '[redacted]', routine: '_bt_check_unique',
        sql: `INSERT INTO "users" ("login","age") VALUES ($1,[redacted]);`,
      },
    });
    expect(redact({ user: model(NEVER) })).toEqual({ user: '[model]' });
    expect(redact({ fields: { login: 'is taken' }, detail: 'abc' })).toEqual({ fields: { login: 'is taken' }, detail: 'abc' });
  });

  it('executes no getter of a model, an item or an error', () => {
    const run = vi.fn(() => S);
    const trap = (target: object, ...keys: string[]): object => {
      for (const key of keys) Object.defineProperty(target, key, { get: run, enumerable: true, configurable: true });
      return target;
    };
    const values = [
      uniqueError(run), model(run), trap({}, 'dataValues', '_previousDataValues'), trap({}, 'sql', 'parameters', 'parent', 'original', 'fields'),
      trap({ path: 'x' }, 'value', 'instance'), trap(new Error('x'), 'errors', 'detail', 'where', 'parent'), trap([], '0'), trap({}, 'type', 'data'),
      trap({ value: 'x' }, 'name'),
    ];
    expect(shown(values).includes(S)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the same errors printed as text', () => {
  it.each<[string, string]>([
    ['inspect of the error', inspect(uniqueError(() => S), { depth: 20 })],
    ['inspect of the pg error', inspect(pgError(), { depth: 20 })],
    ['JSON of the error', JSON.stringify({ name: 'SequelizeUniqueConstraintError', ...plain(uniqueError(() => S)) })],
    ['JSON of the pg error', JSON.stringify(plain(pgError()))],
    ['escaped JSON', JSON.stringify(JSON.stringify(plain(pgError())))],
    ['inspect of an item', inspect(item(() => S), { depth: 20 })],
    ['JSON of an item', JSON.stringify(item(() => S))],
    ['inspect of a model', inspect(model(() => S), { depth: 20 }).replace(/zq7xvwkft: '[^']*'/, '')],
    ['JSON of model data', JSON.stringify({ dataValues: { name: S } })],
    ['the log line of Sequelize', `Executing (default): INSERT INTO "users" ("login") VALUES ($1) RETURNING "id"; "${S}"`],
    ['the log line with bind', `Executed (default): UPDATE "users" SET "login"=$1; bind: ["${S}"]`],
    ['stack of an error', String(new Error(`Key (login)=(${S}) already exists.`).stack)],
  ])('%s', (_name, text) => {
    expect(text.includes(S)).toBe(true);
    expect(redactText(text).includes(S)).toBe(false);
  });
});
