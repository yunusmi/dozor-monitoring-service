-- The operator roles of Q-98 (T-197), cluster-wide. Run by `sh infra/dev/db.sh roles` as the superuser in one transaction (psql -1);
-- idempotent. dev.compose.yml (pg_roles) makes the same roles and membership at the first start of a NEW volume; a volume made before
-- T-197 needs `db.sh roles` once, before migration 0004-24 (it grants to both roles and fails without them), and the postgres
-- service recreated afterwards so that its healthcheck knows the membership (infra/dev/README.md).
-- DEVELOPMENT PASSWORDS ONLY. Production: infra/prod/postgres/roles.sql.
--
--   dozor_operator  the admin API only (the operator panel). LOGIN, NO BYPASSRLS. No right on any table of a company: it reads them only
--                   through the aggregate functions of dozor_stats, and writes only operators, operator_audit_log and abuse_flags.
--   dozor_stats     NOLOGIN. Owns the reviewed SECURITY DEFINER aggregate functions (migration 0004-25); SELECT of the columns they read,
--                   through SELECT-only policies TO dozor_stats. Nobody can log in as it.
-- Each run forces login, the attributes, the password, VALID UNTIL, CONNECTION LIMIT and the role-level settings of both roles, and their
-- memberships: exactly one, dozor_owner may SET ROLE dozor_stats (WITH INHERIT FALSE, so the owner gets none of its rights and none of its
-- policies; SET TRUE, because ALTER FUNCTION ... OWNER TO dozor_stats in a migration needs it). Every other membership of the two roles is
-- revoked. Rights on objects are not touched: the migrations grant them.
SELECT format('CREATE ROLE %I', r.name)
  FROM (VALUES ('dozor_operator'), ('dozor_stats')) AS r(name)
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r.name)
\gexec

ALTER ROLE dozor_operator WITH LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 PASSWORD 'dev-only-operator' VALID UNTIL 'infinity';
ALTER ROLE dozor_stats    WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 PASSWORD NULL VALID UNTIL 'infinity';
ALTER ROLE dozor_operator RESET ALL;
ALTER ROLE dozor_stats    RESET ALL;

SELECT format('REVOKE %I FROM %I', g.rolname, m.rolname)
  FROM pg_auth_members am
  JOIN pg_roles g ON g.oid = am.roleid
  JOIN pg_roles m ON m.oid = am.member
 WHERE (g.rolname IN ('dozor_operator', 'dozor_stats') OR m.rolname IN ('dozor_operator', 'dozor_stats'))
   AND NOT (g.rolname = 'dozor_stats' AND m.rolname = 'dozor_owner')
\gexec

GRANT dozor_stats TO dozor_owner WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
