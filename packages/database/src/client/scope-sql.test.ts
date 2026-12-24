import { describe, expect, it } from 'vitest';
import { DbError } from './errors.ts';
import { DatabaseConfigError } from './params.ts';
import { commitSql, CONTEXT_CHANGED_MARKER, CONTEXT_SETTINGS, type Context, contextChanged, enterSql, textLiteral } from './scope-sql.ts';

const ORG = '0190a000-0000-7000-8000-00000000000a';
const USER = '0190a000-0000-7000-8000-00000000000b';

const code = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof DbError || error instanceof DatabaseConfigError) return error.code;
    throw error;
  }
  return 'ok';
};

const LITERAL = /pg_catalog\.convert_from\(pg_catalog\.decode\('([0-9a-f]*)', 'hex'\), 'UTF8'\)/g;
const decoded = (sql: string): string[] => [...sql.matchAll(LITERAL)].map((m) => Buffer.from(m[1] ?? '', 'hex').toString('utf8'));
/** The settings and values that enterSql sets, in order. */
const sets = (sql: string): [string, string][] =>
  [...sql.matchAll(/pg_catalog\.set_config\('([a-z_.]+)', pg_catalog\.convert_from\(pg_catalog\.decode\('([0-9a-f]*)', 'hex'\), 'UTF8'\), true\)/g)].map(
    (m) => [m[1] ?? '', Buffer.from(m[2] ?? '', 'hex').toString('utf8')],
  );
/** The settings and values that commitSql compares, in order. */
const compared = (sql: string): [string, string][] =>
  [...sql.matchAll(/pg_catalog\.current_setting\('([a-z_.]+)', true\) = pg_catalog\.convert_from\(pg_catalog\.decode\('([0-9a-f]*)', 'hex'\), 'UTF8'\)/g)].map(
    (m) => [m[1] ?? '', Buffer.from(m[2] ?? '', 'hex').toString('utf8')],
  );
/** What is left of a statement without its literals: only the fixed text of the builder. */
const skeleton = (sql: string): string => sql.replaceAll(LITERAL, 'L');

/** Values an attacker would like to see in a statement. */
const HOSTILE = [
  "o'brien@example.com",
  "x'); SELECT set_config('app.org_id', '0190a000-0000-7000-8000-00000000000c', true); --@example.com",
  'a\\b@example.com',
  "a\\'; COMMIT; --@example.com",
  "E'\\x27'@example.com",
  '$$@example.com',
  '$tag$; ROLLBACK; $tag$',
  '"quoted"@example.com',
  "'||current_user||'",
  '/* */ -- x',
  ';',
  '%_\u007f',
  'ünïcödé-€-😀@example.com',
  'pg_catalog.decode',
] as const;

describe('textLiteral', () => {
  it('writes only hexadecimal digits of the UTF-8 bytes, and decodes back to the value', () => {
    for (const value of ['', 'x', ...HOSTILE, 'a'.repeat(1_024)]) {
      const literal = textLiteral(value);
      expect(literal).toMatch(/^pg_catalog\.convert_from\(pg_catalog\.decode\('[0-9a-f]*', 'hex'\), 'UTF8'\)$/);
      expect(decoded(literal)).toEqual([value]);
    }
    expect(textLiteral("'")).toBe("pg_catalog.convert_from(pg_catalog.decode('27', 'hex'), 'UTF8')");
  });

  it('refuses what is not a short string of text', () => {
    for (const value of ['\u0000', 'a\u0000b', '\u0001', 'a\nb', '\r', '\t', '\u001f', '\ud800', 'a\udc00', '\udc00\ud800', 'a'.repeat(1_025)]) {
      expect(code(() => textLiteral(value))).toBe('invalid_context');
    }
    for (const value of [undefined, null, 1, Number.NaN, {}, [], Buffer.from('x'), new String('x')]) {
      expect(code(() => textLiteral(value))).toBe('invalid_context');
    }
  });
});

describe('enterSql', () => {
  it('BEGIN and one SELECT that sets every setting, the unused ones empty, and the timeouts', () => {
    const sql = enterSql({ 'app.org_id': ORG, 'app.user_id': USER }, 30_000);
    expect(sql.startsWith('BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SELECT ')).toBe(true);
    expect(sets(sql)).toEqual([
      ['app.org_id', ORG],
      ['app.user_id', USER],
      ['app.lookup_email', ''],
      ['app.lookup_hash', ''],
      ['app.lookup_identity', ''],
      ['app.lookup_public', ''],
      ['app.operator_id', ''],
      ['statement_timeout', '30000'],
      ['idle_in_transaction_session_timeout', '30000'],
    ]);
    expect(sql).toContain('current_user::text AS role_name');
    expect(sql).toContain('AS is_super');
    expect(sql).toContain('AS is_bypass');
  });

  it.each(CONTEXT_SETTINGS)('a hostile value of %s is only a value: two statements, the same fixed text, the value back', (name) => {
    const plain = skeleton(enterSql({}, 1_000));
    for (const value of HOSTILE) {
      const sql = enterSql({ [name]: value }, 1_000);
      expect(skeleton(sql)).toBe(plain);
      expect(sql.split(';')).toHaveLength(2);
      expect(sets(sql).find(([setting]) => setting === name)?.[1]).toBe(value);
    }
  });

  it('refuses a context value or a timeout that cannot be written', () => {
    expect(code(() => enterSql({ 'app.lookup_email': 'a\u0000b' }, 1_000))).toBe('invalid_context');
    expect(code(() => enterSql({ 'app.lookup_public': '\ud800' }, 1_000))).toBe('invalid_context');
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(code(() => enterSql({}, timeoutMs))).toBe('invalid_timeout');
    }
    expect(sets(enterSql({}, 1)).at(-1)).toEqual(['idle_in_transaction_session_timeout', '1']);
    expect(sets(enterSql({}, 2_147_483_647)).at(-1)).toEqual(['idle_in_transaction_session_timeout', '2147483647']);
  });
});

describe('commitSql', () => {
  it('compares every setting and the role, then COMMIT, in one query of two statements', () => {
    const context: Context = { 'app.lookup_hash': 'ab'.repeat(32) };
    const sql = commitSql(context, 'dozor_app');
    expect(compared(sql)).toEqual(CONTEXT_SETTINGS.map((name) => [name, context[name] ?? '']));
    expect(sql).toMatch(/AND current_user::text = pg_catalog\.convert_from\(pg_catalog\.decode\('646f7a6f725f617070', 'hex'\), 'UTF8'\) THEN '1'/);
    expect(sql).toContain(`ELSE '${CONTEXT_CHANGED_MARKER}' END)::int AS verified`);
    expect(sql.endsWith('; COMMIT')).toBe(true);
    expect(sql.split(';')).toHaveLength(2);
  });

  it.each(CONTEXT_SETTINGS)('a hostile value of %s is only a value', (name) => {
    const plain = skeleton(commitSql({}, 'dozor_app'));
    for (const value of HOSTILE) {
      const sql = commitSql({ [name]: value }, 'dozor_app');
      expect(skeleton(sql)).toBe(plain);
      expect(compared(sql).find(([setting]) => setting === name)?.[1]).toBe(value);
    }
    expect(skeleton(commitSql({}, "dozor_app' OR true --"))).toBe(plain);
  });

  it('refuses a value that cannot be written', () => {
    expect(code(() => commitSql({ 'app.org_id': '\u0000' }, 'dozor_app'))).toBe('invalid_context');
    expect(code(() => commitSql({}, 'dozor\u0000app'))).toBe('invalid_context');
  });
});

describe('contextChanged', () => {
  it('is the failed cast of the marker only', () => {
    expect(contextChanged({ code: '22P02', message: `invalid input syntax for type integer: "${CONTEXT_CHANGED_MARKER}"` })).toBe(true);
    // Another language of the server quotes it differently.
    expect(contextChanged({ code: '22P02', message: `ungültige Eingabesyntax für Typ integer: »${CONTEXT_CHANGED_MARKER}«` })).toBe(true);
    expect(contextChanged({ code: '22P02', message: 'invalid input syntax for type integer: "x"' })).toBe(false);
    expect(contextChanged({ code: '25P02', message: CONTEXT_CHANGED_MARKER })).toBe(false);
    expect(contextChanged({ code: '22P02' })).toBe(false);
    for (const value of [undefined, null, '22P02', 1]) expect(contextChanged(value)).toBe(false);
  });
});
