# @dozor/database

Schema, migrations, row level security, the tenant transaction and the Sequelize models. T-022 is the core part (access, environments,
services, checks, secrets, agents); T-023 adds the rest as `src/models/ops` and `migrations/0002*`.

## Design

### Two lines of defence

1. **Postgres.** Every table has ENABLE and FORCE row level security and policies `TO dozor_app` only. The policies read transaction-local
   settings; a missing or empty one gives no rows, a malformed one an error. `dozor_owner` has no policy at all, so under FORCE it sees and
   writes nothing (migrations: see Backfills). Only `dozor_system` (BYPASSRLS) sees all companies, with column grants.
2. **The client** (`src/client`). The only way to a connection is a scope: a transaction of its own, with the settings of exactly one context.

| Scope | Settings | Sees |
|---|---|---|
| `db.tenant(orgId, fn)` | `app.org_id` | one company, and the `users` rows of its members |
| `db.tenant(orgId, { userId }, fn)` | `app.org_id`, `app.user_id` | the same plus the own account. Needed to insert a membership |
| `db.user(userId, fn)` | `app.user_id` | the own account, own memberships, the companies of those memberships |
| `db.lookup(kind, value, fn)` | `app.lookup_*` | at most the rows with exactly this email, token hash, OAuth identity or public key |
| `system.system(fn)` | none | `createSystemDatabase`, role `dozor_system`, all companies, granted columns only |

Every scope writes ALL settings with `set_config(name, $1, true)`, the unused ones as `''`, so nothing can be left from before.

### Tables

PK `(org_id, id)` for tenant tables, every foreign key between tenant tables starts with `org_id`: a row of A cannot reference a row of B,
and no unique constraint of a tenant table spans companies (no existence oracle), except random 256-bit token hashes.

| Table | Context | Policies (all TO dozor_app) |
|---|---|---|
| users | account | self; SELECT by exact email; SELECT as a member of the current company |
| user_credentials | account | self only. Password hash, TOTP: never visible in a tenant scope, hence not in `users` |
| user_identities | account | self; SELECT by exact provider and subject |
| sessions, refresh_tokens, password_reset_tokens, pairing_codes | account | self; SELECT by exact token hash |
| email_codes, backup_codes | account | self |
| account_audit_log | account | self, SELECT and INSERT |
| orgs | company | tenant; SELECT of the own companies (only when no company is set) |
| memberships | company | tenant SELECT, UPDATE, DELETE; INSERT only for `user_id = app.user_id`; SELECT own (no company set) |
| org_settings, domain_verifications | company | tenant |
| invites, api_tokens, agents | company | tenant; SELECT by exact token hash |
| audit_log | company | tenant, SELECT and INSERT |
| environments, services, service_envs, service_deps, secrets, secret_values | company | tenant |
| checks | company | tenant; SELECT by exact heartbeat token hash |
| "SequelizeMeta" | none | the only table without RLS: written by sequelize-cli as the owner, no grant for anybody else |

### Sign-in lookups, before the company is known

| Who asks | Setting | Table | Returns (`src/models/core/lookups.ts`) | Then |
|---|---|---|---|---|
| login, verify, forgot | `app.lookup_email` | users | user id | `db.user` |
| OAuth callback | `app.lookup_identity` | user_identities | user id | `db.user` |
| session, refresh, reset, pairing | `app.lookup_hash` | four token tables | ids | `db.user` |
| API token, agent, invite | `app.lookup_hash` | api_tokens, agents, invites | id, company id | `db.tenant` |
| heartbeat | `app.lookup_hash` | checks | check id, company id | `db.tenant` |

### Decisions

- `audit_log.org_id` is NOT NULL. Actions without a company (auth, me) go to `account_audit_log`, keyed by user. A nullable `org_id` would
  need a policy with an exception, and one mistake in it shows the rows of everybody. What a company admin sees of sign-ins is an open question.
- Both logs are append only for `dozor_app` (no UPDATE, DELETE, TRUNCATE); `at` is not insertable, the database sets it.
- Arrays of ids (`env_scope`, `env_ids`, `run_from`, `used_by`) have no foreign key. A trigger checks every element on write, against the rows
  of the SAME company, under row locks like a foreign key, for `env_ids` of a check against the environments of its service. A later
  deletion leaves a dangling id: it grants nothing and runs nothing; cleaning it up belongs to the API.
- Secrets are stored as envelopes of `@dozor/crypto` only: a CHECK verifies the frame. Tokens are 32-byte hashes.
- A column the spec leaves open is nullable or has no default, see Deviations.
