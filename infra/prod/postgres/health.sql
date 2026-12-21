-- Prints `ok` four times only when provisioning (roles.sql + database.sql for `dozor`) is complete, TLS is on and the settings are
-- the expected ones: a half-finished init stays unhealthy. The checks of the dev stand (dev.compose.yml, pg_health_sql) plus TLS.
-- Run in database `postgres` by health.sh with -v min_conns=<n>.
SELECT 'ok' WHERE
  EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_owner' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_app' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_system' AND rolcanlogin AND NOT rolsuper AND rolbypassrls)
  AND (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'dozor') = 'dozor_owner'
  AND has_database_privilege('dozor_app', 'dozor', 'CONNECT')
  AND has_database_privilege('dozor_system', 'dozor', 'CONNECT')
  AND NOT has_database_privilege('dozor_app', 'dozor', 'TEMPORARY')
  AND NOT has_database_privilege('dozor_system', 'dozor', 'TEMPORARY')
  AND NOT has_database_privilege('dozor_app', 'dozor', 'CREATE')
  AND NOT has_database_privilege('dozor_system', 'dozor', 'CREATE')
  AND NOT has_database_privilege('dozor_app', 'postgres', 'CONNECT')
  AND NOT has_database_privilege('dozor_system', 'postgres', 'CONNECT')
  AND NOT has_database_privilege('dozor_owner', 'postgres', 'CONNECT')
  AND NOT EXISTS (
    SELECT FROM pg_auth_members am
     WHERE am.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('dozor_owner', 'dozor_app', 'dozor_system'))
        OR am.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('dozor_owner', 'dozor_app', 'dozor_system')));
SELECT 'ok' WHERE current_setting('max_connections')::int >= :min_conns;
SELECT 'ok' WHERE current_setting('ssl') = 'on' AND current_setting('password_encryption') = 'scram-sha-256';
\c dozor
SELECT 'ok' WHERE
  EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb')
  AND EXISTS (SELECT FROM pg_extension WHERE extname = 'citext')
  AND (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public') = 'dozor_owner'
  AND has_schema_privilege('dozor_app', 'public', 'USAGE')
  AND has_schema_privilege('dozor_system', 'public', 'USAGE')
  AND NOT has_schema_privilege('dozor_app', 'public', 'CREATE')
  AND NOT has_schema_privilege('dozor_system', 'public', 'CREATE');
