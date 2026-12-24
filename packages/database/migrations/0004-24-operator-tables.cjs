'use strict';
// The operator side of Dozor (T-197; Q-98 and Q-24, owner 2026-12-20 and 2026-12-23): the tables of the operator panel (Q4, Q5).
//  1. dozor_operator, a login role of the admin API only (NO BYPASSRLS, provisioned with dozor_stats outside the migrations:
//     infra/dev/operator-roles.sql, infra/prod/postgres/roles.sql), gets CONNECT on this database and USAGE on schema public; dozor_stats
//     (NOLOGIN, the owner of the aggregate functions of 0004-25) USAGE on schema public. Here and not in database.sql of the dev stand, so
//     every existing database gets them with the migration; the roles themselves must exist first (a GRANT to a missing role fails).
//  2. operators: the registry of operators (Q-24), separate from users. The credential (`dz_op_` + 32 random bytes, apps/api
//     src/modules/admin/operator.ts) is stored as its SHA-256 only, unique across all operators; disabled_at switches one off. How an
//     operator signs in is T-198. No DELETE: the audit log refers to the operator.
//  3. operator_audit_log: every action of an operator, append only. An operator writes only in its own name (operator_id = app.operator_id);
//     trigger operator_audit_log_append_only refuses (42501) UPDATE, DELETE and TRUNCATE to everybody, the owner too. org_id has no foreign
//     key: the entry outlives the company. Nothing deletes it (no retention decided).
//  4. abuse_flags: the flags of BUSINESS_LOGIC 12 per company (abuse.ts of the API), set and cleared by the operator side.
//  5. org_signups: the address a company was created from (Q-98 item 5), a table of its own because every member of a company may read
//     every column of orgs. The API inserts it as dozor_app in the scope of the new company and can never read it back; dozor_stats reads it
//     (0004-25) to count companies per address; dozor_system (the janitor of the worker, a separate task) deletes rows older than 90 days:
//     it may read org_id and created_at and DELETE, and trigger org_signups_delete_expired_only refuses (42501) it a younger row.
// The three operator tables have row level security with policies TO dozor_operator only, read the operator context app.operator_id (the
// lookup by credential hash reads app.lookup_hash) and are closed to dozor_app and dozor_system (no grant). They guard against the wrong
// scope, not against a stolen password: the first operator is made in a scope whose app.operator_id is its own new id.
// Deploy order: the roles (`dozor.sh db-roles` in production, `db.sh roles` on the dev stand), then this migration, then the code of T-198.
// Nothing running uses these tables yet. Rollback: the down drops the tables with their rows (operators, the operator audit, flags and
// sign-up addresses are lost) and takes the database and schema rights back.
const { HASH, NOW, ORG, TIME, label, migration, rls } = require('../config/migration.cjs');

// Missing or empty: NULL, no row matches; malformed: an error. As ORG of the frame, for the operator.
const OPERATOR = "(SELECT nullif(current_setting('app.operator_id', true), '')::uuid)";
const opPolicy = (table, name, command, using, check) =>
  `CREATE POLICY ${name} ON public.${table} FOR ${command} TO dozor_operator` +
  (using === null ? '' : ` USING (${using})`) +
  (check === undefined ? '' : ` WITH CHECK (${check})`) +
  ';';
const operating = `${OPERATOR} IS NOT NULL`;
const FLAGS = "('many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid')";
const clearable = `${operating} AND (cleared_by IS NULL OR cleared_by = ${OPERATOR})`;

module.exports = migration(__filename, {
  up: [
    `GRANT USAGE ON SCHEMA public TO dozor_operator, dozor_stats;
     DO $do$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO dozor_operator', current_database()); END $do$;`,

    `CREATE TABLE public.operators (
       id uuid CONSTRAINT operators_pkey PRIMARY KEY,
       name text NOT NULL CONSTRAINT operators_name_check CHECK (${label('name', 120)}),
       credential_hash bytea NOT NULL CONSTRAINT operators_credential_hash_key UNIQUE
         CONSTRAINT operators_credential_hash_check CHECK (octet_length(credential_hash) = 32),
       created_at ${NOW},
       disabled_at ${TIME},
       CONSTRAINT operators_disabled_check CHECK (disabled_at >= created_at)
     );
     ${rls('operators')}
     ${opPolicy('operators', 'lookup_hash', 'SELECT', `credential_hash = ${HASH}`)}
     ${opPolicy('operators', 'operator_read', 'SELECT', operating)}
     ${opPolicy('operators', 'operator_issue', 'INSERT', null, operating)}
     ${opPolicy('operators', 'operator_update', 'UPDATE', operating, operating)}
     GRANT SELECT, INSERT (id, name, credential_hash), UPDATE (name, credential_hash, disabled_at) ON public.operators TO dozor_operator;`,

    `CREATE FUNCTION public.operator_audit_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the operator audit log is append only', TABLE = TG_TABLE_NAME;
     END $fn$;
     REVOKE ALL ON FUNCTION public.operator_audit_append_only() FROM PUBLIC;
     CREATE TABLE public.operator_audit_log (
       id uuid CONSTRAINT operator_audit_log_pkey PRIMARY KEY,
       operator_id uuid NOT NULL CONSTRAINT operator_audit_log_operator_fkey REFERENCES public.operators (id) ON DELETE RESTRICT,
       action text NOT NULL CONSTRAINT operator_audit_log_action_check CHECK (${label('action', 100)}),
       object_type text NOT NULL CONSTRAINT operator_audit_log_object_type_check CHECK (${label('object_type', 100)}),
       object_id text CONSTRAINT operator_audit_log_object_id_check CHECK (length(object_id) <= 200),
       org_id uuid,
       diff jsonb CONSTRAINT operator_audit_log_diff_check CHECK (jsonb_typeof(diff) = 'object' AND pg_column_size(diff) <= 1048576),
       at ${NOW}
     );
     CREATE INDEX operator_audit_log_at_idx ON public.operator_audit_log (at DESC, id DESC);
     CREATE INDEX operator_audit_log_operator_idx ON public.operator_audit_log (operator_id, at DESC);
     CREATE INDEX operator_audit_log_org_idx ON public.operator_audit_log (org_id, at DESC) WHERE org_id IS NOT NULL;
     CREATE TRIGGER operator_audit_log_append_only BEFORE UPDATE OR DELETE ON public.operator_audit_log
       FOR EACH ROW EXECUTE FUNCTION public.operator_audit_append_only();
     CREATE TRIGGER operator_audit_log_no_truncate BEFORE TRUNCATE ON public.operator_audit_log
       FOR EACH STATEMENT EXECUTE FUNCTION public.operator_audit_append_only();
     ${rls('operator_audit_log')}
     ${opPolicy('operator_audit_log', 'operator_read', 'SELECT', operating)}
     ${opPolicy('operator_audit_log', 'operator_append', 'INSERT', null, `operator_id = ${OPERATOR}`)}
     GRANT SELECT, INSERT (id, operator_id, action, object_type, object_id, org_id, diff) ON public.operator_audit_log TO dozor_operator;`,

    `CREATE TABLE public.abuse_flags (
       org_id uuid NOT NULL CONSTRAINT abuse_flags_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       flag text NOT NULL CONSTRAINT abuse_flags_flag_check CHECK (flag IN ${FLAGS}),
       created_at ${NOW},
       cleared_at ${TIME},
       cleared_by uuid CONSTRAINT abuse_flags_cleared_by_fkey REFERENCES public.operators (id) ON DELETE RESTRICT,
       CONSTRAINT abuse_flags_pkey PRIMARY KEY (org_id, flag),
       CONSTRAINT abuse_flags_cleared_check CHECK ((cleared_at IS NULL) = (cleared_by IS NULL))
     );
     CREATE INDEX abuse_flags_open_idx ON public.abuse_flags (created_at DESC) WHERE cleared_at IS NULL;
     CREATE INDEX abuse_flags_cleared_by_idx ON public.abuse_flags (cleared_by) WHERE cleared_by IS NOT NULL;
     ${rls('abuse_flags')}
     ${opPolicy('abuse_flags', 'operator_read', 'SELECT', operating)}
     ${opPolicy('abuse_flags', 'operator_flag', 'INSERT', null, `${operating} AND cleared_by IS NULL`)}
     ${opPolicy('abuse_flags', 'operator_clear', 'UPDATE', clearable, clearable)}
     GRANT SELECT, INSERT (org_id, flag), UPDATE (cleared_at, cleared_by) ON public.abuse_flags TO dozor_operator;`,

    `CREATE FUNCTION public.org_signups_delete_expired_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF current_user = 'dozor_system' THEN
         RAISE EXCEPTION USING ERRCODE = 'insufficient_privilege', MESSAGE = 'the janitor deletes sign-up addresses 90 days old only', TABLE = 'org_signups';
       END IF;
       RETURN OLD;
     END $fn$;
     REVOKE ALL ON FUNCTION public.org_signups_delete_expired_only() FROM PUBLIC;
     CREATE TABLE public.org_signups (
       org_id uuid CONSTRAINT org_signups_pkey PRIMARY KEY CONSTRAINT org_signups_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       ip inet NOT NULL CONSTRAINT org_signups_ip_check
         CHECK (masklen(ip) = CASE family(ip) WHEN 4 THEN 32 ELSE 128 END AND NOT ip << inet '::ffff:0:0/96'),
       created_at ${NOW}
     );
     CREATE INDEX org_signups_created_idx ON public.org_signups (created_at);
     CREATE TRIGGER org_signups_delete_expired_only BEFORE DELETE ON public.org_signups FOR EACH ROW
       WHEN (OLD.created_at >= now() - interval '90 days') EXECUTE FUNCTION public.org_signups_delete_expired_only();
     ${rls('org_signups')}
     CREATE POLICY tenant_append ON public.org_signups FOR INSERT TO dozor_app WITH CHECK (org_id = ${ORG});
     GRANT INSERT (org_id, ip) ON public.org_signups TO dozor_app;
     GRANT SELECT (org_id, created_at), DELETE ON public.org_signups TO dozor_system;`,
  ],
  down: [
    `DROP TABLE public.org_signups;
     DROP FUNCTION public.org_signups_delete_expired_only();`,
    `DROP TABLE public.abuse_flags;`,
    `DROP TABLE public.operator_audit_log;
     DROP FUNCTION public.operator_audit_append_only();`,
    `DROP TABLE public.operators;`,
    `DO $do$ BEGIN EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM dozor_operator', current_database()); END $do$;
     REVOKE USAGE ON SCHEMA public FROM dozor_operator, dozor_stats;`,
  ],
});
