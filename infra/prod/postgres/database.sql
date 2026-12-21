-- Per-database setup, the same as the dev stand (dev.compose.yml, pg_database). Run as the superuser, connected to the database,
-- with -v dbname=<name>, in one transaction (psql -1): provision.sh at the first start, restore.sh before a restore. Extensions need
-- the superuser; everything afterwards is owned by dozor_owner.
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;

ALTER DATABASE :"dbname" OWNER TO dozor_owner;
-- Database level: no PUBLIC rights (CONNECT, TEMPORARY).
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC, dozor_app, dozor_system;
GRANT CONNECT ON DATABASE :"dbname" TO dozor_owner, dozor_app, dozor_system;

REVOKE ALL ON SCHEMA public FROM PUBLIC, dozor_app, dozor_system;
ALTER SCHEMA public OWNER TO dozor_owner;
GRANT USAGE ON SCHEMA public TO dozor_app, dozor_system;

-- PostgreSQL grants EXECUTE on new functions to PUBLIC by default; objects of dozor_owner do not.
ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- No default privileges for dozor_app or dozor_system: each migration grants exactly what the role needs.
