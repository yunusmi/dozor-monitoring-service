import { afterEach, describe, expect, it } from 'vitest';
import { createAppDatabase } from './database.ts';
import { checkConnectionParams, checkDatabaseOptions, DatabaseConfigError, type DatabaseOptions, debugLoggingEnabled, parseDatabaseUrl } from './params.ts';

const code = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof DatabaseConfigError) return error.code;
    throw error;
  }
  return 'ok';
};
const good: DatabaseOptions = {
  host: 'db.internal',
  port: 5432,
  user: 'dozor_app',
  password: 'p',
  database: 'dozor',
  tls: false,
  poolMax: 5,
  acquireTimeoutMs: 1000,
  connectTimeoutMs: 1000,
  scopeTimeoutMs: 1000,
  applicationName: 'x',
};

describe('parseDatabaseUrl', () => {
  it('takes a complete URL apart', () => {
    expect(parseDatabaseUrl('postgresql://dozor_app:p%40ss%2Fw@db.internal:6543/dozor')).toEqual({
      host: 'db.internal',
      port: 6543,
      user: 'dozor_app',
      password: 'p@ss/w',
      database: 'dozor',
    });
    expect(parseDatabaseUrl('postgres://u:p@[::1]:5432/d').host).toBe('::1');
  });

  it.each([
    ['', 'invalid_url'],
    ['nonsense', 'invalid_url'],
    ['mysql://u:p@h:1/d', 'invalid_url'],
    ['postgresql://h:1/d', 'invalid_url'],
    ['postgresql://u@h:1/d', 'invalid_url'],
    ['postgresql://u:@h:1/d', 'invalid_url'],
    ['postgresql://:p@h:1/d', 'invalid_url'],
    ['postgresql://u:p@:1/d', 'invalid_url'],
    ['postgresql://u:p@h/d', 'invalid_url'],
    ['postgresql://u:p@h:1', 'invalid_url'],
    ['postgresql://u:p@h:1/', 'invalid_url'],
    ['postgresql://u:p@h:1/d/e', 'invalid_url'],
    ['postgresql://u:p@h1,h2:1/d', 'missing_host'],
    ['postgresql://u:p@%2Ftmp:1/d', 'missing_host'],
    ['postgresql://u:p@h:0/d', 'missing_port'],
    ['postgresql://u:p@h:65536/d', 'missing_port'],
    ['postgresql://u:p%ZZ@h:1/d', 'invalid_url'],
    ['postgresql://u:p@h:1/%00', 'missing_database'],
    ['postgresql://%20:p@h:1/d', 'missing_user'],
    ['postgresql://u:p@h:1/d?host=evil', 'url_has_parameters'],
    ['postgresql://u:p@h:1/d?sslmode=disable', 'url_has_parameters'],
    ['postgresql://u:p@h:1/d#x', 'url_has_parameters'],
    ['postgresql://u:p@h:1/?host=evil', 'url_has_parameters'],
    [' postgresql://u:p@h:1/d', 'invalid_url'],
  ])('refuses %j', (url, expected) => {
    expect(code(() => parseDatabaseUrl(url))).toBe(expected);
  });

  it('never repeats a part of the URL in the error', () => {
    try {
      parseDatabaseUrl('postgresql://u:very-private@h:1/d?x=1');
    } catch (error) {
      expect(`${String(error)}${JSON.stringify(error)}${String((error as Error).stack)}`).not.toContain('very-private');
      return;
    }
    throw new Error('expected a failure');
  });
});

describe('checks of the options', () => {
  it.each<[Partial<Record<keyof DatabaseOptions, unknown>>, string]>([
    [{ host: '' }, 'missing_host'],
    [{ host: ' ' }, 'missing_host'],
    [{ host: undefined }, 'missing_host'],
    [{ host: '/var/run/postgresql' }, 'missing_host'],
    [{ host: 'a b' }, 'missing_host'],
    [{ port: 0 }, 'missing_port'],
    [{ port: Number.NaN }, 'missing_port'],
    [{ port: 1.5 }, 'missing_port'],
    [{ port: '5432' }, 'missing_port'],
    [{ user: '' }, 'missing_user'],
    [{ user: null }, 'missing_user'],
    [{ password: '' }, 'missing_password'],
    [{ password: undefined }, 'missing_password'],
    [{ database: '' }, 'missing_database'],
    [{ database: 'a\u0000b' }, 'missing_database'],
    [{ poolMax: 0 }, 'invalid_pool'],
    [{ poolMax: Number.POSITIVE_INFINITY }, 'invalid_pool'],
    [{ poolMax: 201 }, 'invalid_pool'],
    [{ acquireTimeoutMs: 0 }, 'invalid_timeout'],
    [{ connectTimeoutMs: Number.NaN }, 'invalid_timeout'],
    [{ scopeTimeoutMs: 600_001 }, 'invalid_timeout'],
    [{ tls: undefined }, 'invalid_tls'],
    [{ tls: true }, 'invalid_tls'],
    [{ tls: null }, 'invalid_tls'],
    [{ tls: { ca: '' } }, 'invalid_tls'],
  ])('%j is %s', (change, expected) => {
    const options = { ...good, ...change } as DatabaseOptions;
    expect(code(() => checkDatabaseOptions(options))).toBe(expected);
    expect(code(() => createAppDatabase(options, () => ({})))).toBe(expected);
  });

  it('accepts complete options, exactly at the bounds', () => {
    for (const change of [{}, { poolMax: 200 }, { scopeTimeoutMs: 600_000 }, { port: 65_535 }, { tls: {} }, { tls: { ca: '-----BEGIN\nX' } }]) {
      expect(code(() => checkDatabaseOptions({ ...good, ...change }))).toBe('ok');
    }
    expect(checkConnectionParams(good)).not.toHaveProperty('tls');
  });
});

describe('DEBUG', () => {
  const before = process.env.DEBUG;
  afterEach(() => {
    if (before === undefined) Reflect.deleteProperty(process.env, 'DEBUG');
    else process.env.DEBUG = before;
  });

  it.each(['sequelize', 'sequelize:sql:pg', 'sequelize:*', '*', 'express:*,sequelize:sql*', 'a sequelize', 's*'])('%s is refused: it prints every value', (value) => {
    expect(debugLoggingEnabled(value)).toBe(true);
    process.env.DEBUG = value;
    expect(code(() => createAppDatabase(good, () => ({})))).toBe('debug_logging');
  });

  it.each([undefined, '', 'express', 'vite:deps'])('%s is harmless', (value) => {
    expect(debugLoggingEnabled(value)).toBe(false);
  });
});
