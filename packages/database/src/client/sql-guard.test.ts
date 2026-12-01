import { describe, expect, it } from 'vitest';
import { statementProblem } from './sql-guard.ts';

describe('statements that may run', () => {
  it.each([
    'SELECT 1',
    'select 1;',
    '  SELECT 1  ;  -- end',
    '(SELECT 1) UNION (SELECT 2)',
    'INSERT INTO "public"."services" ("id") VALUES ($1) RETURNING "id";',
    'UPDATE services SET name = $1 WHERE id = $2',
    'DELETE FROM services',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'VALUES (1)',
    `SELECT 'set_config; COMMIT' AS text`,
    `SELECT 'it''s; COMMIT' AS text`,
    `SELECT 'back\\slash' AS text`,
    'SELECT $$ set_config($1) ; COMMIT $$',
    'SELECT $tag$ $$ ; COMMIT $tag$',
    'SELECT 1 /* set_config; /* nested */ COMMIT */',
    '-- COMMIT\nSELECT 1',
    'SELECT "name" FROM "services" AS "Service" WHERE "Service"."id" = \'x\'',
    `SELECT * FROM t WHERE token_hash = E'\\\\x00ff' LIMIT 1;`,
    'SELECT a::uuid[], b->>\'x\', c @> d FROM t',
    'SELECT current_setting($1, true)',
    'SELECT 1.5e10, 0x1F, .5',
    `SELECT n'x', x'1F'`,
    'SAVEPOINT "0190a000-0000-4000-8000-000000000000-sp-1";',
    'ROLLBACK TO SAVEPOINT "0190a000-0000-4000-8000-000000000000-sp-12";',
    'SELECT 1 FROM t WHERE имя = 1',
    'SELECT reset_at, commit_id, set_name, copy FROM t',
  ])('%s', (sql) => {
    expect(statementProblem(sql)).toBeNull();
  });
});

describe('statements that may not', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['/* x */', 'empty'],
    [';', 'empty'],
    ['COMMIT', 'statement'],
    ['commit;', 'statement'],
    ['/* SELECT */ COMMIT', 'statement'],
    ['-- SELECT\nCOMMIT', 'statement'],
    ['-- SELECT\rCOMMIT', 'statement'],
    ['SET app.org_id = 1', 'statement'],
    ['DO $$ BEGIN END $$', 'statement'],
    ['EXPLAIN SELECT 1', 'statement'],
    ['TABLE services', 'statement'],
    ['CALL p()', 'statement'],
    ['LOCK services', 'statement'],
    ['(COMMIT)', 'statement'],
    ["'SELECT'", 'statement'],
    ['"select" 1', 'statement'],
    ['1 SELECT', 'statement'],
    ['SAVEPOINT x', 'statement'],
    ['SAVEPOINT "0190a000-0000-4000-8000-000000000000-sp-1"; COMMIT', 'statement'],
    ['ROLLBACK', 'statement'],
    ['ROLLBACK TO SAVEPOINT x', 'statement'],
    ['SELECT 1; COMMIT', 'several'],
    ['SELECT 1;;', 'several'],
    ['SELECT 1; /* x */ SELECT 2', 'several'],
    [`SELECT 'a'';'; COMMIT`, 'several'],
    ['SELECT $$a$$; COMMIT', 'several'],
    [`SELECT E'\\\\x00'; COMMIT`, 'several'],
    [`SELECT set_config('a', 'b', true)`, 'name'],
    [`SELECT SET_CONFIG('a', 'b', true)`, 'name'],
    [`SELECT "set_config"('a', 'b', true)`, 'name'],
    [`SELECT pg_catalog . "set_config" ('a', 'b', true)`, 'name'],
    [`SELECT/**/set_config('a', 'b', true)`, 'name'],
    [`SELECT 'x'set_config('a', 'b', true)`, 'name'],
    [`SELECT 1,set_config('a', 'b', true)`, 'name'],
    [`SELECT $$x$$, set_config('a', 'b', true)`, 'name'],
    [`SELECT $1, set_config('a', 'b', true)`, 'name'],
    [`SELECT 1 + set_config('a', 'b', true)::int`, 'name'],
    [`WITH x AS (SELECT set_config('a', 'b', true)) SELECT * FROM x`, 'name'],
    [`SELECT E'\\\\x00', set_config('a', 'b', true)`, 'name'],
    [`SELECT query_to_xml('select 1', true, true, '')`, 'name'],
    [`SELECT database_to_xml_and_xmlschema(true, true, '')`, 'name'],
    [`SELECT * FROM ts_stat('select 1')`, 'name'],
    [`SELECT ts_rewrite('a'::tsquery, 'select 1')`, 'name'],
    ['SELECT * FROM pg_stat_activity', 'name'],
    ['UPDATE pg_settings SET setting = 1', 'name'],
    ['SELECT lo_import($1)', 'name'],
    ['SELECT lowrite(1, $1)', 'name'],
    ['SELECT _timescaledb_functions.x()', 'name'],
    ['SELECT pg_terminate_backend(1)', 'name'],
    ['SELECT U&"set\\005fconfig"(1)', 'escape'],
    [`SELECT u&'x'`, 'escape'],
    [`SELECT E'\\'; COMMIT; --'`, 'escape'],
    [`SELECT e'x'`, 'escape'],
    [`SELECT E'\\\\x00zz'`, 'escape'],
    [`SELECT E'\\\\x00'\n'\\'; COMMIT; --'`, 'escape'],
    [`SELECT E'\\\\x00' '\\'; COMMIT; --'`, 'escape'],
    ['SELECT $тег$ x $тег$', 'escape'],
    ['SELECT $ 1', 'escape'],
    [`SELECT 'open`, 'unterminated'],
    ['SELECT "open', 'unterminated'],
    ['SELECT $$open', 'unterminated'],
    ['SELECT $a$ $b$', 'unterminated'],
    ['SELECT 1 /* open /* nested */', 'unterminated'],
  ])('%j: %s', (sql, problem) => {
    expect(statementProblem(sql)).toBe(problem);
  });

  it('a long statement is read in linear time', () => {
    const started = performance.now();
    expect(statementProblem(`SELECT ${"'x', ".repeat(200_000)} $1, "a", 1`)).toBeNull();
    expect(statementProblem(`SELECT ${'$1, '.repeat(100_000)} 1`)).toBeNull();
    expect(statementProblem(`SELECT ${'/*'.repeat(200_000)}`)).toBe('unterminated');
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});
