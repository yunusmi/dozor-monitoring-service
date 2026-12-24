-- Per-database setup, the same as the dev stand (dev.compose.yml, pg_database). Run as the superuser, connected to the database,
-- with -v dbname=<name>, in one transaction (psql -1): provision.sh at the first start, restore.sh before a restore. Extensions need
-- the superuser; everything afterwards is owned by dozor_owner.
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;

ALTER DATABASE :"dbname" OWNER TO dozor_owner;
-- Database level: no PUBLIC rights (CONNECT, TEMPORARY).
-- dozor_operator and dozor_stats (T-197): migration 0004-24 grants the same (CONNECT, USAGE) and its down takes them back; they are here
-- too because a restore (restore.sh) brings back no database-level right. dozor_stats never connects.
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC, dozor_app, dozor_system, dozor_operator, dozor_stats;
GRANT CONNECT ON DATABASE :"dbname" TO dozor_owner, dozor_app, dozor_system, dozor_operator;

REVOKE ALL ON SCHEMA public FROM PUBLIC, dozor_app, dozor_system, dozor_operator, dozor_stats;
ALTER SCHEMA public OWNER TO dozor_owner;
GRANT USAGE ON SCHEMA public TO dozor_app, dozor_system, dozor_operator, dozor_stats;

-- PostgreSQL grants EXECUTE on new functions to PUBLIC by default; objects of dozor_owner do not.
ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- No default privileges for dozor_app or dozor_system: each migration grants exactly what the role needs.
