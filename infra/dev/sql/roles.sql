-- Cluster-wide roles of the dev stand. Idempotent. Run as the superuser.
-- DEVELOPMENT PASSWORDS ONLY. Production roles and secrets are provisioned elsewhere.
--
--   dozor_owner   owns databases and all objects; runs migrations. LOGIN, no SUPERUSER, no BYPASSRLS.
--   dozor_app     the API/worker request path. DML only, NO SUPERUSER, NO BYPASSRLS: row level security always applies.
--   dozor_system  cross-tenant system work (scheduler, outbox relay). BYPASSRLS, DML only, no DDL, no SUPERUSER.
--                 Use only for code that must see all organisations; every such use is reviewed.
SELECT 'CREATE ROLE dozor_owner LOGIN PASSWORD ''dev-only-owner'''
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_owner')\gexec
SELECT 'CREATE ROLE dozor_app LOGIN PASSWORD ''dev-only-app'''
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_app')\gexec
SELECT 'CREATE ROLE dozor_system LOGIN PASSWORD ''dev-only-system'''
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dozor_system')\gexec
-- Attributes are (re-)asserted explicitly, so a pre-existing role cannot keep wrong ones.
ALTER ROLE dozor_owner  NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
ALTER ROLE dozor_app    NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
ALTER ROLE dozor_system NOSUPERUSER BYPASSRLS   NOCREATEROLE NOCREATEDB;
