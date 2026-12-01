-- Per-database setup. Run as the superuser, connected to the NEW database, with -v dbname=<name>.
-- Extensions need the superuser; everything afterwards is owned by dozor_owner.
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS citext;

ALTER DATABASE :"dbname" OWNER TO dozor_owner;
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"dbname" TO dozor_owner, dozor_app, dozor_system;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO dozor_owner;
GRANT USAGE ON SCHEMA public TO dozor_app, dozor_system;

-- Objects created by dozor_owner (migrations) are usable by the other roles without per-migration GRANTs.
-- Rights: app and system get DML on tables, USAGE/SELECT/UPDATE on sequences, EXECUTE on functions.
-- No DDL, no TRUNCATE. RLS is enforced for dozor_app; dozor_system bypasses it by role attribute.
ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dozor_app, dozor_system;
ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO dozor_app, dozor_system;
ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO dozor_app, dozor_system;
