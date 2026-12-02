import { inspect } from 'node:util';
import {
  AggregateError as SequelizeAggregateError,
  BulkRecordError,
  ConnectionAcquireTimeoutError,
  ConnectionError,
  ConnectionRefusedError,
  DatabaseError,
  EmptyResultError,
  ExclusionConstraintError,
  ForeignKeyConstraintError,
  HostNotFoundError,
  InstanceError,
  OptimisticLockError,
  QueryError,
  TimeoutError,
  UniqueConstraintError,
  ValidationError,
  ValidationErrorItem,
} from 'sequelize';
import { describe, expect, it } from 'vitest';
import { DbError, type DbErrorCode, outgoingError, quietDriverError, toDbError } from './errors.ts';

const SECRET = 'S3cr3t-Value-7731';

function driverError(code: string, extra: object = {}): Error & { sql: string } {
  return Object.assign(new Error(`message ${SECRET}`), {
    name: 'error',
    severity: 'ERROR',
    code,
    detail: `Key (email)=(${SECRET}) already exists.`,
    where: SECRET,
    hint: SECRET,
    internalQuery: SECRET,
    sql: `INSERT ${SECRET}`,
    parameters: [SECRET],
    schema: 'public',
    table: 'users',
    column: 'email',
    constraint: 'users_email_key',
    ...extra,
  });
}
const printed = (error: unknown): string => `${inspect(error, { depth: 12, showHidden: true, getters: true })}${String(error)}${JSON.stringify(error)}`;
const item = (): ValidationErrorItem => Reflect.construct(ValidationErrorItem, [SECRET, 'unique violation', 'email', SECRET, { email: SECRET }, 'not_unique']) as ValidationErrorItem;
const unique = (): UniqueConstraintError => new UniqueConstraintError({ message: SECRET, errors: [item()], parent: driverError('23505'), fields: { email: SECRET } });
const optimisticLock = (): OptimisticLockError => new OptimisticLockError({ message: SECRET, modelName: 'User', values: { email: SECRET }, where: { id: SECRET } });

const everyError: [string, () => unknown, DbErrorCode][] = [
  ['a unique violation', unique, 'unique_violation'],
  ['a foreign key violation', () => new ForeignKeyConstraintError({ message: SECRET, parent: driverError('23503'), value: SECRET }), 'foreign_key_violation'],
  ['an exclusion violation', () => new ExclusionConstraintError({ message: SECRET, parent: driverError('23P01'), fields: { a: SECRET } }), 'exclusion_violation'],
  ['a database error', () => new DatabaseError(driverError('22P02')), 'invalid_value'],
  ['a check violation', () => new DatabaseError(driverError('23514')), 'check_violation'],
  ['a timeout of the server', () => new TimeoutError(driverError('57014')), 'timeout'],
  ['an optimistic lock error', optimisticLock, 'optimistic_lock'],
  ['a bulk record error with the row', () => Reflect.construct(BulkRecordError, [unique(), { email: SECRET }]) as unknown, 'unique_violation'],
  ['a bulk record error around a lock error', () => Reflect.construct(BulkRecordError, [optimisticLock(), { email: SECRET }]) as unknown, 'optimistic_lock'],
  [
    'an aggregate error of Sequelize',
    () => new SequelizeAggregateError([Reflect.construct(BulkRecordError, [unique(), { email: SECRET }]) as Error, new Error(SECRET)]),
    'unique_violation',
  ],
  ['an aggregate error of the language', () => new AggregateError([new Error(SECRET), unique()], SECRET), 'unique_violation'],
  ['an aggregate error with holes', () => new AggregateError([undefined, null, unique()], SECRET), 'unique_violation'],
  ['an aggregate error inside another', () => new AggregateError([new AggregateError([optimisticLock()], SECRET)], SECRET), 'optimistic_lock'],
  ['a validation error', () => new ValidationError(SECRET, [item()]), 'validation'],
  ['an instance error', () => new InstanceError(SECRET), 'unknown'],
  ['a query error', () => new QueryError(SECRET), 'unknown'],
  ['an empty result', () => new EmptyResultError(SECRET), 'unknown'],
  ['a refused connection', () => new ConnectionRefusedError(Object.assign(new Error(SECRET), { code: 'ECONNREFUSED', address: SECRET })), 'connection'],
  ['an unknown host', () => new HostNotFoundError(Object.assign(new Error(SECRET), { code: 'ENOTFOUND', hostname: SECRET })), 'connection'],
  ['a connection error', () => new ConnectionError(new Error(SECRET)), 'connection'],
  ['an exhausted pool', () => new ConnectionAcquireTimeoutError(new Error(SECRET)), 'timeout'],
  ['a raw driver error', () => driverError('23505'), 'unique_violation'],
  ['a raw socket error', () => Object.assign(new Error(SECRET), { code: 'ECONNRESET', address: SECRET }), 'connection'],
  ['an error with the SQL attached', () => Object.assign(new Error(SECRET), { sql: SECRET }), 'unknown'],
  ['a finished transaction', () => Object.assign(new Error(`commit has been called, ${SECRET}`), { sql: SECRET }), 'unknown'],
  ['an application error with a cause', () => new Error(SECRET, { cause: unique() }), 'unique_violation'],
  ['an application error with a deep cause', () => new Error(SECRET, { cause: new Error(SECRET, { cause: new Error('x', { cause: optimisticLock() }) }) }), 'optimistic_lock'],
  ['a thrown object that looks like one', () => ({ name: 'SequelizeUniqueConstraintError', fields: { email: SECRET } }), 'unique_violation'],
];

describe('what leaves a scope', () => {
  it.each(everyError)('%s', (_name, make, code) => {
    const outgoing = outgoingError(make());
    expect(outgoing).toBeInstanceOf(DbError);
    expect(outgoing).toMatchObject({ name: 'DbError', code });
    expect(printed(outgoing)).not.toContain(SECRET);
    expect(outgoing).not.toHaveProperty('cause');
    expect(Object.keys(outgoing as DbError).sort()).toEqual(['code', 'column', 'constraint', 'name', 'sqlState', 'table']);
  });

  it('a cause chain without an end and a cycle are replaced as well', () => {
    const cycle = new Error(SECRET);
    cycle.cause = cycle;
    expect(outgoingError(cycle)).toBeInstanceOf(Error);
    let deep: Error = unique();
    for (let i = 0; i < 50; i += 1) deep = new Error(SECRET, { cause: deep });
    expect(printed(outgoingError(deep))).not.toContain(SECRET);
  });

  it.each([new Error('own'), new TypeError('own'), new DbError('timeout'), 'text', 42, null, undefined, { code: 'conflict' }, new Error('x', { cause: new Error('y') })])(
    'an error of the application passes unchanged: %s',
    (error) => {
      expect(outgoingError(error)).toBe(error);
    },
  );
});

describe('what Sequelize gets to see', () => {
  it('has names and codes only, and swallows the SQL and the parameters', () => {
    const quiet = quietDriverError(driverError('23505'));
    Object.assign(quiet, { sql: SECRET, parameters: [SECRET] });
    expect(quiet).toMatchObject({ code: '23505', constraint: 'users_email_key', table: 'users', column: 'email' });
    expect(Reflect.get(quiet, 'sql')).toBeUndefined();
    expect(Reflect.get(quiet, 'parameters')).toBeUndefined();
    expect(printed(quiet)).not.toContain(SECRET);
    expect(toDbError(new DatabaseError(Object.assign(quiet, { sql: SECRET })))).toMatchObject({ code: 'unique_violation', constraint: 'users_email_key' });
  });

  it('keeps the code of the client through Sequelize', () => {
    const wrapped = new DatabaseError(Object.assign(quietDriverError(new DbError('scope_closed')), { sql: '' }));
    expect(toDbError(wrapped)).toMatchObject({ code: 'scope_closed' });
  });
});

describe('DbError', () => {
  it.each(['a b', `x'; ${SECRET}`, '', 'a'.repeat(64), '1x', 5, null, {}])('takes no name that is not a name: %j', (name) => {
    const error = Reflect.construct(DbError, ['unknown', { constraint: name, table: name, column: name, sqlState: name }]) as DbError;
    expect(error).toMatchObject({ constraint: null, table: null, column: null });
    expect(printed(error)).not.toContain(SECRET);
  });

  it.each([
    ['23505', 'unique_violation'],
    ['23503', 'foreign_key_violation'],
    ['23514', 'check_violation'],
    ['23502', 'not_null_violation'],
    ['22P02', 'invalid_value'],
    ['22001', 'invalid_value'],
    ['42501', 'permission_denied'],
    ['40001', 'serialization_failure'],
    ['40P01', 'deadlock'],
    ['57014', 'timeout'],
    ['55P03', 'timeout'],
    ['25P02', 'aborted_transaction'],
    ['28P01', 'connection'],
    ['3D000', 'unknown'],
    ['53300', 'connection'],
    ['57P01', 'connection'],
    ['08006', 'connection'],
    ['42P01', 'unknown'],
    ['not-a-state', 'unknown'],
  ])('SQLSTATE %s is %s', (state, code) => {
    expect(toDbError(driverError(state)).code).toBe(code);
  });
});
