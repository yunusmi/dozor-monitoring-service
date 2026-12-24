-- Prints `ok` four times only when provisioning (roles.sql + database.sql for `dozor`) is complete, TLS is on and the settings are
-- the expected ones: a half-finished init stays unhealthy. The checks of the dev stand (dev.compose.yml, pg_health_sql) plus TLS, plus
-- the two roles of T-197 (an existing volume needs `dozor.sh db-roles` once, before the migrations of T-197, to be healthy again).
-- Run in database `postgres` by health.sh with -v min_conns=<n>.
SELECT 'ok' WHERE
  EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_owner' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_app' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_system' AND rolcanlogin AND NOT rolsuper AND rolbypassrls)
  -- T-197 (Q-98): the admin API logs in without BYPASSRLS; the owner of the aggregates cannot log in at all
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_operator' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
  AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_stats' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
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
  AND NOT has_database_privilege('dozor_operator', 'dozor', 'TEMPORARY')
  AND NOT has_database_privilege('dozor_operator', 'dozor', 'CREATE')
  AND NOT has_database_privilege('dozor_operator', 'postgres', 'CONNECT')
  AND NOT has_database_privilege('dozor_stats', 'dozor', 'CONNECT')
  -- memberships: exactly one, dozor_owner may SET ROLE dozor_stats and inherits nothing of it (roles.sql)
  AND NOT EXISTS (
    SELECT FROM pg_auth_members am
     WHERE (am.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('dozor_owner', 'dozor_app', 'dozor_system', 'dozor_operator', 'dozor_stats'))
            OR am.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('dozor_owner', 'dozor_app', 'dozor_system', 'dozor_operator', 'dozor_stats')))
       AND NOT (pg_get_userbyid(am.roleid) = 'dozor_stats' AND pg_get_userbyid(am.member) = 'dozor_owner'
                AND NOT am.admin_option AND NOT am.inherit_option AND am.set_option))
  AND EXISTS (
    SELECT FROM pg_auth_members am
     WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'dozor_stats')
       AND am.member = (SELECT oid FROM pg_roles WHERE rolname = 'dozor_owner'));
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
