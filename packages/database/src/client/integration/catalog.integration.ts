import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AreaAccess, type Catalog, checkCatalog, readCatalog } from '../catalog.ts';
import { connect, DATABASES, declaredAccess } from './support.ts';

describe.each(DATABASES.map((database) => ({ database })))('catalog of $database', ({ database }) => {
  let owner: pg.Client;
  let area: AreaAccess;

  beforeAll(async () => {
    owner = await connect('dozor_owner', database);
    area = await declaredAccess();
  });
  afterAll(async () => {
    await owner.end();
  });

  /** Runs the statements in a transaction, checks the catalog it sees, and rolls everything back. */
  async function mutated(...statements: string[]): Promise<string[]> {
    await owner.query('BEGIN');
    try {
      for (const statement of statements) await owner.query(statement);
      return checkCatalog(await readCatalog(owner), area);
    } finally {
      await owner.query('ROLLBACK');
    }
  }

  it('is exactly the declared one', async () => {
    expect(checkCatalog(await readCatalog(owner), area)).toEqual([]);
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
    expect(checkCatalog(await readCatalog(owner), area)).toEqual([]);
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
    expect(checkCatalog(catalog, area).join('\n')).toMatch(problem);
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
