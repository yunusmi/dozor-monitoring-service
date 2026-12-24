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
    // The operator area (T-197, Q-98): dozor_operator, dozor_stats and its SECURITY DEFINER aggregates
    [
      'an undeclared SECURITY DEFINER function',
      [`CREATE FUNCTION g() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT count(*) FROM public.orgs $$`],
      /function not declared: public\.g\(\)[^]*public\.g\(\) is SECURITY DEFINER/,
    ],
    [
      'an undeclared SECURITY DEFINER function of dozor_stats for dozor_operator',
      [
        `CREATE FUNCTION g() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT count(*) FROM public.orgs $$`,
        'REVOKE ALL ON FUNCTION g() FROM PUBLIC',
        'GRANT EXECUTE ON FUNCTION g() TO dozor_operator',
        'GRANT CREATE ON SCHEMA public TO dozor_stats',
        'ALTER FUNCTION g() OWNER TO dozor_stats',
        'REVOKE CREATE ON SCHEMA public FROM dozor_stats',
      ],
      /function not declared: public\.g\(\)/,
    ],
    [
      'an aggregate executable by PUBLIC',
      ['SET ROLE dozor_stats', 'GRANT EXECUTE ON FUNCTION stats_check_load() TO PUBLIC', 'RESET ROLE'],
      /stats_check_load\(\) is executable by .*PUBLIC.*, not dozor_operator only/,
    ],
    [
      'an aggregate executable by the app',
      ['SET ROLE dozor_stats', 'GRANT EXECUTE ON FUNCTION stats_check_load() TO dozor_app', 'RESET ROLE'],
      /stats_check_load\(\) is executable by (?:dozor_app, dozor_operator|dozor_operator, dozor_app), not dozor_operator only/,
    ],
    [
      'an aggregate nobody may run',
      ['SET ROLE dozor_stats', 'REVOKE EXECUTE ON FUNCTION stats_check_load() FROM dozor_operator', 'RESET ROLE'],
      /stats_check_load\(\) is executable by nobody/,
    ],
    [
      'an aggregate without SECURITY DEFINER',
      ['SET ROLE dozor_stats', 'ALTER FUNCTION stats_check_load() SECURITY INVOKER', 'RESET ROLE'],
      /stats_check_load\(\) of dozor_stats is not SECURITY DEFINER/,
    ],
    [
      'an aggregate with another search_path',
      ['SET ROLE dozor_stats', 'ALTER FUNCTION stats_check_load() SET search_path = public, pg_catalog', 'RESET ROLE'],
      /stats_check_load\(\) has the settings .*, not search_path=pg_catalog, pg_temp only/,
    ],
    [
      'an aggregate with one more setting',
      ['SET ROLE dozor_stats', 'ALTER FUNCTION stats_check_load() SET row_security = off', 'RESET ROLE'],
      /stats_check_load\(\) has the settings/,
    ],
    [
      'an aggregate that reads more',
      [
        'GRANT CREATE ON SCHEMA public TO dozor_stats',
        'SET ROLE dozor_stats',
        `CREATE OR REPLACE FUNCTION public.stats_check_load() RETURNS TABLE (region text, checks bigint, runs_per_minute numeric) LANGUAGE sql STABLE
           SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT o.name, 0::bigint, 0::numeric FROM public.orgs o $$`,
        'RESET ROLE',
      ],
      /function public\.stats_check_load\(\) differs from the recorded one/,
    ],
    ['a stats policy for every command', ['DROP POLICY stats_read ON orgs', 'CREATE POLICY stats_read ON orgs FOR ALL TO dozor_stats USING (true) WITH CHECK (true)'], /orgs\.stats_read of dozor_stats is not SELECT only/],
    ['a stats policy for the app', ['ALTER POLICY stats_read ON orgs TO dozor_app'], /policy orgs\.stats_read is for dozor_app/],
    ['a stats policy on a table no aggregate reads', ['CREATE POLICY stats_read ON secrets FOR SELECT TO dozor_stats USING (true)'], /policy not declared: secrets\.stats_read SELECT/],
    ['a dropped stats policy', ['DROP POLICY stats_read ON orgs'], /policy missing: orgs\.stats_read SELECT/],
    ['another column for dozor_stats', ['GRANT SELECT (value_enc) ON secret_values TO dozor_stats'], /grant not declared: public\.secret_values\(value_enc\) SELECT dozor_stats/],
    ['a whole table for dozor_stats', ['GRANT SELECT ON orgs TO dozor_stats'], /grant not declared: public\.orgs SELECT dozor_stats/],
    ['a tenant table for dozor_operator', ['GRANT SELECT ON checks TO dozor_operator'], /grant not declared: public\.checks SELECT dozor_operator/],
    ['a tenant policy for dozor_operator', ['CREATE POLICY op ON checks FOR SELECT TO dozor_operator USING (true)'], /policy not declared: checks\.op SELECT/],
    ['an operator policy for the app', ['ALTER POLICY operator_read ON operators TO dozor_app'], /policy operators\.operator_read is for dozor_app/],
    ['DELETE of the operator audit log', ['GRANT DELETE ON operator_audit_log TO dozor_operator'], /grant not declared: public\.operator_audit_log DELETE dozor_operator/],
    ['the audit log without its trigger', ['DROP TRIGGER operator_audit_log_append_only ON operator_audit_log'], /recorded trigger missing: operator_audit_log\.operator_audit_log_append_only/],
    [
      'a shorter keeping of signup addresses',
      [
        'DROP TRIGGER org_signups_delete_expired_only ON org_signups',
        `CREATE TRIGGER org_signups_delete_expired_only BEFORE DELETE ON org_signups FOR EACH ROW WHEN (OLD.created_at >= now() - interval '1 day') EXECUTE FUNCTION org_signups_delete_expired_only()`,
      ],
      /trigger org_signups\.org_signups_delete_expired_only differs from the recorded one/,
    ],
    ['CREATE on the schema for dozor_stats', ['GRANT CREATE ON SCHEMA public TO dozor_stats'], /schema right not declared: public dozor_stats CREATE/],
    ['CONNECT for dozor_stats', [`GRANT CONNECT ON DATABASE ${database} TO dozor_stats`], /database right not declared: dozor_stats CONNECT/],
    ['TEMPORARY for dozor_operator', [`GRANT TEMPORARY ON DATABASE ${database} TO dozor_operator`], /database right not declared: dozor_operator TEMPORARY/],
  ];
  it.each(cases)('red: %s', async (_name, statements, problem) => {
    const problems = await mutated(...statements);
    expect(problems.join('\n')).toMatch(problem);
  });

  it('is the declared one again after the mutations', async () => {
    expect(checkCatalog(await readCatalog(owner), ACCESS, RECORDED)).toEqual([]);
  });

  // The roles belong to the whole cluster and are shared with other slots, so these mutations are made on a copy of the catalog.
  const member = (role: string, name: string) => ({ role, member: name, admin: false, inherit: true, set: true });
  const statsMembership = (c: Catalog) => c.memberships.find((m) => m.role === 'dozor_stats' && m.member === 'dozor_owner');
  const aggregate = (c: Catalog) => c.functions.find((f) => f.signature === 'public.stats_check_load()');
  const role = (c: Catalog, name: string) => c.roles.find((r) => r.name === name);
  const roleCases: [string, (catalog: Catalog) => void, RegExp][] = [
    ['the app is a member of dozor_system', (c) => c.memberships.push(member('dozor_system', 'dozor_app')), /dozor_app is a member of dozor_system/],
    ['the owner is a member of dozor_system', (c) => c.memberships.push(member('dozor_system', 'dozor_owner')), /dozor_owner is a member/],
    ['the app is a member of a foreign role', (c) => c.memberships.push(member('pg_read_all_data', 'dozor_app')), /dozor_app is a member of pg_read_all_data/],
    ['somebody is a member of the owner', (c) => c.memberships.push(member('dozor_owner', 'x')), /x is a member of dozor_owner/],
    ['the operator is a member of dozor_stats', (c) => c.memberships.push(member('dozor_stats', 'dozor_operator')), /dozor_operator is a member of dozor_stats/],
    ['the app is a member of dozor_stats', (c) => c.memberships.push(member('dozor_stats', 'dozor_app')), /dozor_app is a member of dozor_stats/],
    ['dozor_stats is a member of the owner', (c) => c.memberships.push(member('dozor_owner', 'dozor_stats')), /dozor_stats is a member of dozor_owner/],
    [
      'the owner inherits dozor_stats',
      (c) => Object.assign(statsMembership(c) ?? {}, { inherit: true }),
      /dozor_owner is a member of dozor_stats with other options: .*inherit=true/,
    ],
    ['the owner may grant dozor_stats on', (c) => Object.assign(statsMembership(c) ?? {}, { admin: true }), /with other options: .*admin=true/],
    [
      'the owner may not become dozor_stats',
      (c) => (c.memberships = c.memberships.filter((m) => m !== statsMembership(c))),
      /membership missing: dozor_stats > dozor_owner admin=false inherit=false set=true/,
    ],
    ['the operator may bypass RLS', (c) => Object.assign(role(c, 'dozor_operator') ?? {}, { bypass: true }), /role dozor_operator: BYPASSRLS is true/],
    ['the operator cannot log in', (c) => Object.assign(role(c, 'dozor_operator') ?? {}, { login: false }), /role dozor_operator: LOGIN is false/],
    ['dozor_stats can log in', (c) => Object.assign(role(c, 'dozor_stats') ?? {}, { login: true }), /role dozor_stats: LOGIN is true/],
    ['dozor_stats may bypass RLS', (c) => Object.assign(role(c, 'dozor_stats') ?? {}, { bypass: true }), /role dozor_stats: BYPASSRLS is true/],
    ['a role-level setting of the operator', (c) => c.roleSettings.push({ role: 'dozor_operator', settings: ['app.operator_id=x'] }), /settings of role dozor_operator/],
    ['an aggregate of the owner', (c) => Object.assign(aggregate(c) ?? {}, { owner: 'dozor_owner' }), /stats_check_load\(\) is owned by dozor_owner, not dozor_stats/],
    ['dozor_stats missing', (c) => (c.roles = c.roles.filter((r) => r.name !== 'dozor_stats')), /role missing: dozor_stats/],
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

  it('the app, the system role and the operator role own nothing and can create nothing', async () => {
    for (const role of ['dozor_app', 'dozor_system', 'dozor_operator'] as const) {
      const client = await connect(role, database);
      try {
        for (const sql of [
          'CREATE TABLE t (id int)',
          'CREATE TEMP TABLE t (id int)',
          'CREATE SCHEMA s',
          'SET ROLE dozor_owner',
          'SET ROLE dozor_system',
          'SET ROLE dozor_stats',
          'SET ROLE dozor_operator',
          'CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
        ]) {
          if (sql === `SET ROLE ${role}`) continue;
          await expect(client.query(sql), `${role}: ${sql}`).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await client.end();
      }
    }
  });

  it('the owner inherits nothing of dozor_stats: no aggregate, no row through its policies', async () => {
    await expect(owner.query('SELECT * FROM public.stats_check_load()')).rejects.toMatchObject({ code: '42501' });
    const { rows } = await owner.query<{ n: string }>('SELECT count(*)::text AS n FROM public.orgs');
    expect(rows).toEqual([{ n: '0' }]);
  });
});
