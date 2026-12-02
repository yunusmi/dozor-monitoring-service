import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Catalog, checkCatalog, readCatalog } from '../catalog.ts';
import { ACCESS, RECORDED } from './areas.ts';
import { statementProblem } from '../sql-guard.ts';
import { connect, DATABASES } from './support.ts';

describe.each(DATABASES.map((database) => ({ database })))('catalog of $database', ({ database }) => {
  let owner: pg.Client;

  beforeAll(async () => {
    owner = await connect('dozor_owner', database);
  });
  afterAll(async () => {
    await owner.end();
  });

  /** Runs the statements in a transaction, checks the catalog it sees, and rolls everything back. */
  async function mutated(...statements: string[]): Promise<string[]> {
    await owner.query('BEGIN');
    try {
      for (const statement of statements) await owner.query(statement);
      return checkCatalog(await readCatalog(owner), ACCESS, RECORDED);
    } finally {
      await owner.query('ROLLBACK');
    }
  }

  it('is exactly the declared one', async () => {
    expect(checkCatalog(await readCatalog(owner), ACCESS, RECORDED)).toEqual([]);
  });

  const cases: [string, string[], RegExp][] = [
    ['a table without ENABLE', ['ALTER TABLE checks DISABLE ROW LEVEL SECURITY'], /public\.checks has no ENABLE/],
    ['a table without FORCE', ['ALTER TABLE checks NO FORCE ROW LEVEL SECURITY'], /public\.checks has no FORCE/],
    ['a new table without RLS', ['CREATE TABLE extra (id uuid)'], /relation not declared: public\.extra/],
    ['a new table without RLS, also as a missing ENABLE', ['CREATE TABLE extra (id uuid)'], /public\.extra has no ENABLE/],
    ['a view of the owner', ['CREATE VIEW all_checks AS SELECT * FROM checks', 'GRANT SELECT ON all_checks TO dozor_app'], /relation not declared: public\.all_checks/],
    ['a materialized view', ['CREATE MATERIALIZED VIEW m AS SELECT * FROM checks'], /relation not declared: public\.m/],
    ['a dropped policy', ['DROP POLICY tenant ON secrets'], /policy missing: secrets\.tenant/],
    ['an additional policy', ['CREATE POLICY more ON secrets FOR SELECT TO dozor_app USING (true)'], /policy not declared: secrets\.more/],
    [
      'a policy without WITH CHECK',
      ['DROP POLICY tenant ON secrets', `CREATE POLICY tenant ON secrets FOR ALL TO dozor_app USING (org_id = current_setting('app.org_id')::uuid)`],
      /policy secrets\.tenant has no WITH CHECK/,
    ],
    [
      'a policy that does not read the company',
      ['DROP POLICY tenant ON secrets', 'CREATE POLICY tenant ON secrets FOR ALL TO dozor_app USING (true) WITH CHECK (true)'],
      /policy secrets\.tenant does not read app\.org_id/,
    ],
    ['a policy whose WITH CHECK is wider', ['ALTER POLICY tenant ON secrets WITH CHECK (true)'], /secrets\.tenant: USING and WITH CHECK differ/],
    ['a policy for PUBLIC', ['ALTER POLICY tenant ON secrets TO PUBLIC'], /policy secrets\.tenant is for public/],
    [
      'a policy that reads its setting and is wider',
      [`ALTER POLICY tenant ON secrets USING (org_id = current_setting('app.org_id')::uuid OR true) WITH CHECK (org_id = current_setting('app.org_id')::uuid OR true)`],
      /policy secrets\.tenant differs from the recorded one/,
    ],
    [
      'a lookup policy that also matches other rows',
      [`ALTER POLICY lookup_hash ON agents USING (token_hash = decode(current_setting('app.lookup_hash', true), 'hex') OR name <> '')`],
      /policy agents\.lookup_hash differs from the recorded one/,
    ],
    [
      'a weaker trigger body',
      [`CREATE OR REPLACE FUNCTION public.check_env_refs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS 'BEGIN RETURN NEW; END'`],
      /function public\.check_env_refs\(\) differs from the recorded one/,
    ],
    ['a dropped trigger', ['DROP TRIGGER checks_refs ON checks'], /recorded trigger missing: checks\.checks_refs/],
    [
      'a trigger on fewer columns',
      ['DROP TRIGGER checks_refs ON checks', 'CREATE TRIGGER checks_refs BEFORE INSERT ON checks FOR EACH ROW EXECUTE FUNCTION check_check_refs()'],
      /trigger checks\.checks_refs differs from the recorded one/,
    ],
    ['a disabled trigger', ['ALTER TABLE checks DISABLE TRIGGER checks_refs'], /trigger checks\.checks_refs is not enabled/],
    ['a time with microseconds', ['ALTER TABLE agents ADD COLUMN t timestamptz'], /agents\.t is timestamp with time zone, not timestamptz\(3\)/],
    ['a time without a zone', ['ALTER TABLE agents ADD COLUMN t timestamp(3)'], /agents\.t has no time zone/],
    ['an INSERT of the whole table', ['GRANT INSERT ON agents TO dozor_app'], /grant not declared: public\.agents INSERT dozor_app/],
    ['a table grant', ['GRANT DELETE ON users TO dozor_app'], /grant not declared: public\.users DELETE dozor_app/],
    ['TRUNCATE', ['GRANT TRUNCATE ON checks TO dozor_app'], /grant not declared: public\.checks TRUNCATE dozor_app/],
    ['UPDATE of the audit log', ['GRANT UPDATE ON audit_log TO dozor_app'], /grant not declared: public\.audit_log UPDATE/],
    ['a column grant', ['GRANT UPDATE (org_id) ON checks TO dozor_app'], /grant not declared: public\.checks\(org_id\) UPDATE dozor_app/],
    ['a column grant to the system role', ['GRANT SELECT (value_enc) ON secret_values TO dozor_system'], /secret_values\(value_enc\) SELECT dozor_system/],
    ['a grant to PUBLIC', ['GRANT SELECT ON orgs TO PUBLIC'], /grant not declared: public\.orgs SELECT PUBLIC/],
    ['a column grant to PUBLIC', ['GRANT SELECT (id) ON orgs TO PUBLIC'], /grant not declared: public\.orgs\(id\) SELECT PUBLIC/],
    ['a missing grant', ['REVOKE SELECT ON orgs FROM dozor_app'], /grant missing: public\.orgs SELECT dozor_app/],
    ['a grant option', ['GRANT SELECT ON orgs TO dozor_app WITH GRANT OPTION'], /grant option: public\.orgs SELECT dozor_app/],
    ['a grant on SequelizeMeta', ['GRANT SELECT ON "SequelizeMeta" TO dozor_app'], /grant not declared: public\.SequelizeMeta SELECT/],
    ['a sequence', ['CREATE SEQUENCE s', 'GRANT USAGE ON SEQUENCE s TO dozor_app'], /relation not declared: public\.s/],
    [
      'default privileges for the app',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner IN SCHEMA public GRANT SELECT ON TABLES TO dozor_app'],
      /default privilege not declared: dozor_owner public r dozor_app SELECT/,
    ],
    [
      'default EXECUTE for PUBLIC',
      ['ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner GRANT EXECUTE ON FUNCTIONS TO PUBLIC'],
      /default privilege missing: dozor_owner {2}f dozor_owner EXECUTE/,
    ],
    [
      'an undeclared function',
      ['CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path = pg_catalog AS $$ SELECT 1 $$'],
      /function not declared: public\.f\(\)/,
    ],
    ['an executable function', ['GRANT EXECUTE ON FUNCTION touch_updated_at() TO PUBLIC'], /touch_updated_at\(\) is executable by PUBLIC/],
    ['an executable function of the app', ['GRANT EXECUTE ON FUNCTION check_env_refs() TO dozor_app'], /check_env_refs\(\) is executable by dozor_app/],
    ['SECURITY DEFINER', ['ALTER FUNCTION check_env_refs() SECURITY DEFINER'], /check_env_refs\(\) is SECURITY DEFINER/],
    ['a function without search_path', ['ALTER FUNCTION check_env_refs() RESET search_path'], /check_env_refs\(\) has no pinned search_path/],
    ['a plain token', ['ALTER TABLE agents ADD COLUMN token text'], /agents\.token may hold a plain secret/],
    ['a plain heartbeat token', ['ALTER TABLE checks ADD COLUMN heartbeat_token text'], /checks\.heartbeat_token may hold a plain secret/],
    ['a token in JSON', ['ALTER TABLE agents ADD COLUMN secrets jsonb'], /agents\.secrets may hold a plain secret/],
    ['bytes without a CHECK', ['ALTER TABLE agents ADD COLUMN key_enc bytea'], /bytea column agents\.key_enc/],
    ['an envelope without its CHECK', ['ALTER TABLE secret_values DROP CONSTRAINT secret_values_value_check'], /bytea column secret_values\.value_enc/],
    ['a hash without its CHECK', ['ALTER TABLE agents DROP CONSTRAINT agents_token_hash_check'], /bytea column agents\.token_hash/],
    ['a password hash without its CHECK', ['ALTER TABLE user_credentials DROP CONSTRAINT user_credentials_password_hash_check'], /user_credentials\.password_hash/],
    ['CREATE on the schema', ['GRANT CREATE ON SCHEMA public TO dozor_app'], /schema right not declared: public dozor_app CREATE/],
    ['PUBLIC on the schema', ['GRANT USAGE ON SCHEMA public TO PUBLIC'], /schema right not declared: public PUBLIC USAGE/],
    ['TEMPORARY on the database', [`GRANT TEMPORARY ON DATABASE ${database} TO dozor_app`], /database right not declared: dozor_app TEMPORARY/],
    ['a schema of its own', ['CREATE SCHEMA side', 'CREATE TABLE side.t (id int)'], /relation not declared: side\.t/],
    ['USAGE on another schema', ['CREATE SCHEMA side', 'GRANT USAGE ON SCHEMA side TO dozor_app'], /schema right not declared: side dozor_app USAGE/],
  ];
  it.each(cases)('red: %s', async (_name, statements, problem) => {
    const problems = await mutated(...statements);
    expect(problems.join('\n')).toMatch(problem);
  });

  it('is the declared one again after the mutations', async () => {
    expect(checkCatalog(await readCatalog(owner), ACCESS, RECORDED)).toEqual([]);
  });

  // The roles belong to the whole cluster and are shared with other slots, so these mutations are made on a copy of the catalog.
  const roleCases: [string, (catalog: Catalog) => void, RegExp][] = [
    ['the app is a member of dozor_system', (c) => c.memberships.push({ role: 'dozor_system', member: 'dozor_app' }), /dozor_app is a member of dozor_system/],
    ['the owner is a member of dozor_system', (c) => c.memberships.push({ role: 'dozor_system', member: 'dozor_owner' }), /dozor_owner is a member/],
    ['the app is a member of a foreign role', (c) => c.memberships.push({ role: 'pg_read_all_data', member: 'dozor_app' }), /dozor_app is a member of pg_read_all_data/],
    ['somebody is a member of the owner', (c) => c.memberships.push({ role: 'dozor_owner', member: 'x' }), /x is a member of dozor_owner/],
    ['the app may bypass RLS', (c) => c.roles.forEach((r) => (r.bypass = true)), /role dozor_app: BYPASSRLS is true/],
    ['the owner is a superuser', (c) => c.roles.forEach((r) => (r.super = true)), /role dozor_owner has too many attributes/],
    ['a role-level setting', (c) => c.roleSettings.push({ role: 'dozor_app', settings: ['app.org_id=x'] }), /settings of role dozor_app/],
    ['an unknown extension function', (c) => c.publicExtensionFunctions.push('public.new_function()'), /extension function .* not declared: public\.new_function/],
  ];
  it.each(roleCases)('red: %s', async (_name, mutate, problem) => {
    const catalog = await readCatalog(owner);
    mutate(catalog);
    expect(checkCatalog(catalog, ACCESS, RECORDED).join('\n')).toMatch(problem);
  });

  it('the filter lets through only listed functions, none of them keeps or changes anything, and the plainest generators are not listed', async () => {
    const { rows } = await owner.query<{ name: string; volatility: string }>(
      `SELECT DISTINCT p.proname::text AS name, p.provolatile::text AS volatility FROM pg_proc p WHERE has_function_privilege('dozor_app', p.oid, 'EXECUTE')`,
    );
    expect(rows.length).toBeGreaterThan(2_500);
    const passes = rows.filter(({ name }) => statementProblem(`SELECT ${name}(1)`) === null || statementProblem(`SELECT "${name}"(1)`) === null);
    expect(passes.length).toBeLessThan(260);
    // The plainest generators. This bounds nothing (see sql-guard.ts): statement_timeout does.
    for (const name of ['generate_series', 'generate_subscripts', 'repeat', 'lpad', 'rpad', 'format', 'time_bucket_gapfill']) {
      expect(passes.map((row) => row.name), name).not.toContain(name);
    }
    const names = [...new Set(passes.filter((row) => row.volatility === 'v').map((row) => row.name))];
    // Volatile for another reason than an effect: a clock, random ids, and an internal function of Timescale with the name of to_timestamp,
    // whose schema the filter refuses.
    expect(names.sort()).toEqual(['clock_timestamp', 'gen_random_uuid', 'to_timestamp']);
  });

  it('the app and the system role own nothing and can create nothing', async () => {
    for (const role of ['dozor_app', 'dozor_system'] as const) {
      const client = await connect(role, database);
      try {
        for (const sql of ['CREATE TABLE t (id int)', 'CREATE TEMP TABLE t (id int)', 'CREATE SCHEMA s', 'SET ROLE dozor_owner', 'SET ROLE dozor_system', 'CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$']) {
          if (role === 'dozor_system' && sql === 'SET ROLE dozor_system') continue;
          await expect(client.query(sql)).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await client.end();
      }
    }
  });
});
