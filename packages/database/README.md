# @dozor/database

Schema, migrations, row level security, the tenant transaction and the Sequelize models. T-022 is the core part (access, environments,
services, checks, secrets, agents); T-023 adds the rest as `src/models/ops`, `migrations/0002*` and `seeders/0002*`.

## Use

```ts
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { defineCoreModels, findSessionByTokenHash, loadMember } from '@dozor/database/models/core';

const db = createAppDatabase({ ...parseDatabaseUrl(url), tls: {}, poolMax: 10, acquireTimeoutMs: 5000, connectTimeoutMs: 5000,
  scopeTimeoutMs: 30_000, applicationName: 'api' }, defineCoreModels); // T-023: (s) => ({ ...defineCoreModels(s), ...defineOpsModels(s) })

const services = await db.tenant(orgId, ({ models, transaction }) => models.Service.findAll({ transaction }));
```

Every option is explicit. `parseDatabaseUrl` takes a complete URL only (no parameters); PG* variables have no influence. `DEBUG=sequelize*`
is refused (it prints every value), so is a process with Sequelize CLS.

## Commands

```sh
pnpm --filter @dozor/database test                                                        # no database, skips nothing
pnpm --filter @dozor/database exec vitest run --config config/vitest.integration.mjs      # the dev stand and two slot databases
```

The second command undoes and repeats all migrations on `dozor_t022` and `dozor_t022b` (other slots: `DOZOR_IT_DATABASES=dozor_t1,dozor_t2`,
only names of that form, never `dozor`), so both must belong to the run alone: two runs at the same time need two pairs. Files run one after
another. Without the stand, or with a slot that is not empty after undoing everything, it fails; it never skips.

Migrations: `db:migrate`, `db:rollback`, `db:seed`, `db:status` with a complete literal `DATABASE_MIGRATION_URL`, role `dozor_owner`, no
PG* variables, no extra arguments. With a bare `--` sequelize-cli ignores the URL and loads `config/config.cjs`, which throws. The demo seeder
needs `NODE_ENV=development`, a database on this machine and no other company in it; it can run again without a change.

## Design

### Two lines of defence

1. **Postgres.** Every table has ENABLE and FORCE row level security and policies `TO dozor_app` only. The policies read transaction-local
   settings; a missing or empty one gives no rows, a malformed one an error. `dozor_owner` has no policy at all, so under FORCE it sees and
   writes nothing (see Backfills). Only `dozor_system` (BYPASSRLS) sees all companies, with column grants.
2. **The client** (`src/client`). The only way to a connection is a scope: a transaction of its own, with the settings of exactly one context.

| Scope | Settings | Sees |
|---|---|---|
| `db.tenant(orgId, fn)` | `app.org_id` | one company, and the `users` rows of its members |
| `db.tenant(orgId, { userId }, fn)` | `app.org_id`, `app.user_id` | the same plus the own account. Needed to insert a membership |
| `db.user(userId, fn)` | `app.user_id` | the own account, own memberships, the companies of those memberships |
| `db.lookup(kind, value, fn)` | one of `app.lookup_*` | at most the rows with exactly this email, token hash, OAuth identity or public key |
| `system.system(fn)` | none | `createSystemDatabase`, role `dozor_system`, all companies, granted columns only |

Every scope writes ALL settings with `set_config(name, $1, true)`, the unused ones as `''`; checks that the role is the expected one and does
not bypass RLS; sends each statement with the extended protocol (the server accepts one statement per message) through a filter
(`sql-guard.ts`); checks the settings again before COMMIT; treats a COMMIT that Postgres answers with ROLLBACK as a failure. After a timeout,
a cancellation or an un-awaited statement the connection is closed, not reused. What the callback keeps (transaction, scope, handle) is
revoked before the connection goes back to the pool. CLS and AsyncLocalStorage are not used. Nested calls need a second connection.

### Tables, owners and policies

The primary key of a tenant table is `(org_id, id)` and every foreign key between tenant tables starts with `org_id`: a row of A cannot
reference a row of B, and no unique constraint of a tenant table spans companies (no existence oracle), except the hashes of random 256-bit
tokens, the company id and the public slug. Every ON DELETE is explicit.

| Table | Policies (all TO dozor_app) |
|---|---|
| users | self; SELECT by exact email; SELECT as a member of the current company |
| user_credentials | self only. Password hash and TOTP are not columns of `users`: a policy cannot hide a column from fellow members |
| user_identities | self; SELECT by exact provider and subject |
| sessions, refresh_tokens, password_reset_tokens, pairing_codes | self; SELECT by exact token hash |
| email_codes, backup_codes | self |
| account_audit_log | self, SELECT and INSERT |
| orgs | tenant; SELECT of the own companies while no company is set |
| memberships | tenant SELECT, UPDATE, DELETE; INSERT only for `user_id = app.user_id`; SELECT own while no company is set |
| org_settings, environments, domain_verifications, services, service_envs, service_deps, secrets, secret_values | tenant |
| invites, api_tokens, agents | tenant; SELECT by exact token hash |
| checks | tenant; SELECT by exact heartbeat token hash |
| audit_log | tenant, SELECT and INSERT |

Explicit list of tables without RLS: `"SequelizeMeta"` only (names of applied migrations, made by sequelize-cli as the owner, no grant).

### Grants

`src/models/core/access.ts` is the declared matrix, the catalog test compares it with pg_catalog in both directions. S, I, D are for the whole
table, U always for named columns (never ids, `org_id`, `kind`, `type`, region, slug, times of creation).

| Table | dozor_app | dozor_system |
|---|---|---|
| users, user_credentials, sessions, refresh_tokens, email_codes, password_reset_tokens, pairing_codes | S I U | |
| backup_codes | S I U D | |
| user_identities | S I D | |
| orgs | S I U | S (id) |
| org_settings | S I U | S (org_id, retention) |
| environments | S I U D | S (org_id, id) |
| memberships, invites, api_tokens, domain_verifications, secrets, secret_values, service_deps | S I U D | |
| services | S I U D | S (org_id, id, type) |
| service_envs | S I U D | S |
| checks | S I U D | S (schedule columns; no config, no heartbeat token) |
| agents | S I U D | S (org_id, id, status, last_seen_at), U (status) |
| audit_log, account_audit_log | S, I without `at` | |

Nothing for PUBLIC, no default privileges, no SECURITY DEFINER, no executable function: trigger functions need no EXECUTE. The extensions leave
326 functions executable by PUBLIC (`src/client/extension-functions.ts`); they belong to the superuser, the owner cannot revoke them.

### Sign-in lookups, before the company is known

| Who asks | Setting | Table | Function of `models/core` returns | Then |
|---|---|---|---|---|
| login, verify, forgot | `app.lookup_email` | users | user id | `db.user` |
| OAuth callback | `app.lookup_identity` | user_identities | user id | `db.user` |
| session, refresh, reset, pairing | `app.lookup_hash` | four token tables | row id, user id | `db.user` |
| API token, agent, invite | `app.lookup_hash` | three tables | row id, company id | `db.tenant` |
| heartbeat | `app.lookup_hash` | checks | check id, company id | `db.tenant` |

A hit is not an authentication: expiry, revocation, lockout, one-time use and rights are checked in the scope that follows. `app.lookup_public`
is reserved for public status pages (T-023).

### Access scope: NULL never means "everything"

`memberships`, `invites` and `api_tokens` store `scope_kind` ('all' or 'list') next to `env_scope`; both are NOT NULL without a default and a
CHECK ties them (an 'all' row has an empty list). core's `envScope` is made only by `toEnvScope`: ('all', []) is `null`, ('list', ids) is
`ids`, everything else throws, so an outer join without a match, `array_agg` over nothing or a forgotten column never widens access. Write with
`fromEnvScope`. `loadMember(scope, userId, lock)` reads role and scope of a member or an inviter: a transaction that writes because of a right
reads that right with 'share' or 'update'. `loadServiceEnvIds` is always a list, disabled environments included. `checks.env_ids` stays
nullable as in DATA_MODEL (NULL = the environments of the service): read it from the row of the check only, never through an outer join.

### Other decisions

- `audit_log.org_id` is NOT NULL. Actions without a company (auth, me) go to `account_audit_log`, keyed by the user. A nullable `org_id` would
  need a policy with an exception, and one mistake in it shows the rows of everybody.
- Arrays (`env_scope`, `env_ids`, `run_from`, `used_by`) have no foreign key. Triggers check every element on write against the rows of the
  SAME company, under row locks like a foreign key; `env_ids` of a check against the environments of its service. They run with the rights and
  policies of the caller. A later deletion leaves a dangling id: it grants nothing and runs nothing; cleaning up belongs to the API.
- Secrets only as envelopes of `@dozor/crypto` (a CHECK verifies the frame of format v1), tokens only as 32-byte hashes, passwords as argon2id,
  short codes as argon2id or a keyed MAC. The heartbeat token is a hash plus an envelope; `config` cannot have a key `token`.
- `service_envs.address_via`: an address with http:// or an IP literal is stored only as 'agent', and an http check from the cloud cannot use
  such a row (two triggers, both lock the service). The other rules of an address belong to core/config and to the checker (SSRF).
- `created_at`, `updated_at`, `at` come from the database.
- Models name only `id` as primary key (`findByPk(id)` works); classes are made per client, so two clients in a process do not share them.
- `findOrCreate` of Sequelize is refused (it creates a function); use `savepoint` with `create`. `sync`, `drop`, `truncate` are refused.

### Errors

`DbError` has `code`, `sqlState`, `constraint`, `table`, `column`: names and codes, no values, no `cause`. Driver errors lose their text before
Sequelize sees them, so errors caught INSIDE a callback have no values either. An application error that wraps a database error is replaced.

### What a caller can still do wrong

| Mistake | Who notices |
|---|---|
| forgets `transaction` | the client: `outside_scope` |
| a raw query with string concatenation (SQL injection) | cannot change company or run a second statement, but reads and writes inside the company. A lint rule for non-literal `query(...)` would help |
| passes a wrong `orgId` (from the request instead of the session and membership) | nobody here. T-025: one place makes the id, `loadMember` first. Lint cannot see it |
| uses the transaction of an outer scope inside an inner one | works in the OUTER company. Lint: shadowed or captured `transaction` |
| nests scopes on a small pool | a timeout of the pool, never a mix |
| `db.lookup` with a value that is not exact | nothing matches |
| reads `envScope` without `toEnvScope` | lint: forbid `.envScope` outside access-loaders |
| imports `pg` or `sequelize` directly and opens its own connection | RLS: sees nothing. Lint: forbid both imports outside this package (worth adding) |
| creates the client with the system role | the client refuses (`wrong_role`) |
| a hostile process that has the password of dozor_app | can set any context: RLS protects from mistakes, not from stolen credentials |

### Backfills

FORCE also filters `dozor_owner`, with or without `app.org_id`: an UPDATE in a migration changes nothing and does not fail. Use

```js
async (q) => withoutForce(q, ['checks'], (run) => run('UPDATE public.checks SET ...')),
```

from `config/migration.cjs`: FORCE is lifted and restored inside the transaction of the migration, under the ACCESS EXCLUSIVE lock of ALTER
TABLE, so nobody else sees the table without it and a failure restores it. Name every table the statements and their triggers touch.

### Migrations

`migration({ up, down })` runs everything in ONE transaction as `dozor_owner` (anybody else is refused) under an advisory lock, with a lock
timeout of 10 s; errors are printed without values. A failure leaves nothing. sequelize-cli writes `SequelizeMeta` after the commit: a crash
exactly between leaves an applied migration that is not listed, and the next run fails loudly ("already exists"). Files are `.cjs`, plain SQL.

## Deviations from DATA_MODEL

| DATA_MODEL | Here | Why |
|---|---|---|
| users.password_hash, totp_secret_enc | `user_credentials` | members of a company may read each other's users row |
| `users`, `sessions` without RLS | RLS by user | they are regional tables now (Q-10) |
| policy `current_setting('app.org_id')::uuid` | missing or empty gives no rows | the setting is empty, not missing, after its first use |
| PK `id` | `(org_id, id)` | composite references, no oracle |
| memberships, api_tokens: env_scope null | `scope_kind` and NOT NULL list | NULL would widen access by accident |
| invites without env_scope | `scope_kind`, `env_scope` | the API sends it |
| invites.invited_by, api_tokens.created_by | member of the company, NULL when the person leaves | Q-51, Q-39; contracts: `created_by` has to become nullable |
| sessions | token_hash, token_expires_at, client (null, Q-46), created_at, expires_at | needed for sign-in |
| api_tokens | mask, created_at | the list shows it |
| audit_log | env_id; account_audit_log | API filter by environment; actions without a company |
| service_envs, service_deps, secret_values without org_id or id | org_id; secret_values.id, created_at, updated_at | RLS; a NULL env_id cannot be part of a primary key |
| service_envs | address_via | Q-39 |
| service_deps | confirmed_at | Q-39 |
| checks.config.token | heartbeat_token_hash, heartbeat_token_enc | Q-42 |
| check severities, kinds and so on without CHECK | CHECK lists | equal to the contracts |
| environments.oncall_enabled, users.locale, users.timezone | NOT NULL, no default | the value is not decided, the API gives it |
| orgs | deletion_requested_at | X2: deletion after 7 days |
| not there | org_settings (mfa_required, sign_in_only null for Q-14, retention 30 and 400), email_codes, password_reset_tokens, backup_codes, refresh_tokens, user_identities, pairing_codes, domain_verifications | acceptance, API.md |
| environments: key, name | the wider bounds of the contracts (key 1 to 40); core allows 2 to 16 | core and contracts differ, the API is stricter |
