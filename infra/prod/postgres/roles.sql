-- Cluster-wide roles of the production server. The same roles and attributes as the dev stand (dev.compose.yml, pg_roles);
-- the passwords come from the environment of the postgres container (\getenv, so they never appear on a command line), never from
-- this file. An unset variable leaves the reference unresolved and the statement fails (ON_ERROR_STOP).
-- Idempotent: each run forces login, the attributes, the password, VALID UNTIL, CONNECTION LIMIT and the role-level settings of
-- the three roles and revokes their role memberships. Run as the superuser in one transaction (psql -1): provision.sh, at the first
-- start of an empty volume, and `dozor.sh db-roles` after a password change. The superuser password follows POSTGRES_PASSWORD
-- (= DOZOR_PG_SUPERUSER_PASSWORD) too, so the healthcheck and the backup service keep working after a rotation.
--   dozor_owner   owns the database and all objects; runs migrations. No SUPERUSER, no BYPASSRLS.
--   dozor_app     request path of API and worker. NO SUPERUSER, NO BYPASSRLS, so RLS always applies.
--   dozor_system  cross-tenant system work of the worker (scheduler, outbox relay). BYPASSRLS, no SUPERUSER, no DDL. Never the API.
\getenv owner_password DOZOR_PG_OWNER_PASSWORD
\getenv app_password DOZOR_PG_APP_PASSWORD
\getenv system_password DOZOR_PG_SYSTEM_PASSWORD
\getenv superuser_password POSTGRES_PASSWORD

ALTER ROLE postgres PASSWORD :'superuser_password';

SELECT format('CREATE ROLE %I', r.name)
  FROM (VALUES ('dozor_owner'), ('dozor_app'), ('dozor_system')) AS r(name)
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r.name)
\gexec

ALTER ROLE dozor_owner  WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 PASSWORD :'owner_password' VALID UNTIL 'infinity';
ALTER ROLE dozor_app    WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 PASSWORD :'app_password' VALID UNTIL 'infinity';
ALTER ROLE dozor_system WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS   INHERIT CONNECTION LIMIT -1 PASSWORD :'system_password' VALID UNTIL 'infinity';
ALTER ROLE dozor_owner  RESET ALL;
ALTER ROLE dozor_app    RESET ALL;
ALTER ROLE dozor_system RESET ALL;

-- No memberships in either direction.
SELECT format('REVOKE %I FROM %I', g.rolname, m.rolname)
  FROM pg_auth_members am
  JOIN pg_roles g ON g.oid = am.roleid
  JOIN pg_roles m ON m.oid = am.member
 WHERE g.rolname IN ('dozor_owner', 'dozor_app', 'dozor_system')
    OR m.rolname IN ('dozor_owner', 'dozor_app', 'dozor_system')
\gexec

-- Nobody connects to the maintenance databases through the PUBLIC pseudo-role.
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
