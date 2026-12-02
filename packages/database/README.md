# @dozor/database

Schema, migrations, row level security, the tenant transaction and the Sequelize models. T-022 is the core part (access, environments,
services, checks, secrets, agents, idempotency keys); T-023 adds the rest as `src/models/ops`, `migrations/0002*` and `seeders/0002*`.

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

Migrations: `db:migrate`, `db:rollback` (one step), `db:seed`, `db:status` with `DATABASE_MIGRATION_URL` of a local database, role
`dozor_owner`, no extra arguments; the scripts (`vitest.workspace.ts`, T-020) parse the URL once and pass sequelize-cli a generated config. A
direct call of the `sequelize` binary loads `config/config.cjs`, which throws; with a connection of its own it goes past the production refusal
of the scripts, only the role check of the frame and the password are left, so never do it. There is no "undo all" and no undo of seeders: the
tests take one step back at a time and call the seeder's `down` themselves. The demo seeder needs `NODE_ENV=development`, a database on this
machine and no other company in it; it can run again without a change. `down` drops the data without a question.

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
not bypass RLS; sends each statement with the extended protocol (the server accepts one statement per message) through a filter; checks the
settings again before COMMIT; treats a COMMIT that Postgres answers with ROLLBACK as a failure. After a timeout, a cancellation or an un-awaited
statement the running statement is cancelled on the server with a cancel request of the protocol (closing the socket alone would let it run
until statement_timeout), and the connection is closed, not reused; otherwise `DISCARD ALL` empties the session (settings, advisory locks, prepared statements,
cursors, LISTEN, temporary tables, sequence cache) before it goes back to the pool, and a connection that cannot be emptied is closed. What the
callback keeps (transaction, scope, handle) is revoked before that. CLS and AsyncLocalStorage are not used. Nested calls need a second connection.

**The filter** (`sql-guard.ts`) is an allow list for functions: a name before `(` is a word of the grammar or one of about 200 listed
functions. Advisory locks, `pg_sleep`, sequences, `setseed`, `random`, the catalogs (`pg_*`, `information_schema`), the administration of
Timescale and everything a later version adds are refused because they are not listed. A column list is possible only after `INTO`:
`WITH x (a) AS` and `AS x (a)` are refused, name the columns inside. A function that is missing is added to the list after looking at what it keeps
or changes; a catalog test shows that no listed function has an effect. The plainest generators of rows and text (`generate_series`,
`generate_subscripts`, `repeat`, `lpad`, `rpad`, `format`, `time_bucket_gapfill`) are not listed, but that does **not** bound what a statement
makes: nested `replace` or `regexp_replace`, `regexp_matches(..., 'g')`, `unnest(string_to_array(...))`, `jsonb_array_elements`, a recursive
`WITH` or a join of tables can still make many rows or long text, and rows in FROM and sorts spill to temporary files. The only bound is the
statement_timeout of the scope. A limit of temporary files is a setting of the server for the role (`temp_file_limit`, it needs the superuser:
T-021).

**The database tests** do not start with less than 20 GB free in the temporary directory, the package and the directories of
`DOZOR_IT_DISKS` (separated by `;`, for example `D:\` for the data of Docker). They stop the whole run when that happens during the run or when
the server has written more than 1 GB of temporary files for one slot. Every call of sequelize-cli and every child run has a time limit.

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
| email_codes, backup_codes, account_idempotency_keys | self |
| account_audit_log | self, SELECT and INSERT |
| orgs | tenant; SELECT of the own companies while no company is set |
| memberships | tenant SELECT, UPDATE, DELETE; INSERT only for `user_id = app.user_id`; SELECT own while no company is set |
| org_settings, environments, domain_verifications, services, service_envs, service_deps, secrets, secret_values, idempotency_keys | tenant |
| invites, api_tokens, agents | tenant; SELECT by exact token hash |
| checks | tenant; SELECT by exact heartbeat token hash |
| audit_log | tenant, SELECT and INSERT |

Explicit list of tables without RLS: `"SequelizeMeta"` (made by sequelize-cli) and `migration_marks` (made by the frame), both names of applied
migrations, both without a grant for anybody.

### Grants

`src/models/core/access.ts` is the declared matrix, the catalog test compares it with pg_catalog in both directions. S and D are for the whole
table. I and U are for named columns: never `created_at`, `updated_at`, `at`; U also never ids, `org_id`, `kind`, `type`, region, slug, the
scope of an invite or a token.

| Table | dozor_app | dozor_system |
|---|---|---|
| users, user_credentials, sessions, refresh_tokens, email_codes, password_reset_tokens, pairing_codes | S I U | |
| backup_codes, account_idempotency_keys | S I U D | |
| user_identities | S I D | |
| orgs | S I U | S (id) |
| org_settings | S I U, not `sign_in_only` | S (org_id, retention) |
| environments | S I U D | S (org_id, id) |
| memberships, invites, api_tokens, domain_verifications, secrets, secret_values, service_deps, idempotency_keys | S I U D | |
| services | S I U D | S (org_id, id, type) |
| service_envs | S I U D | S |
| checks | S I U D | S (schedule columns; no config, no heartbeat token) |
| agents | S I U D | S (org_id, id, status, last_seen_at), U (status) |
| audit_log, account_audit_log | S I | |

Nothing for PUBLIC, no default privileges, no SECURITY DEFINER, no executable function: trigger functions need no EXECUTE. The extensions leave
326 functions executable by PUBLIC (`src/client/extension-functions.ts`); they belong to the superuser, the owner cannot revoke them. Deletion
of companies, accounts and expired rows has no grant yet (T-058, Q-62); the columns it needs have an index on `expires_at`.

### Sign-in lookups, before the company is known

| Who asks | Setting | Table | Function of `models/core` returns | Then |
|---|---|---|---|---|
| login, verify, forgot | `app.lookup_email` | users | user id | `db.user` |
| OAuth callback | `app.lookup_identity` | user_identities | user id | `db.user` |
| session, refresh, reset, pairing | `app.lookup_hash` | four token tables | row id, user id | `db.user` |
| API token, agent, invite | `app.lookup_hash` | three tables | row id, company id | `db.tenant` |
| heartbeat | `app.lookup_hash` | checks | check id, company id | `db.tenant` |

A hit is not an authentication: expiry, revocation, lockout, one-time use and rights are checked in the scope that follows. Whoever can call
`lookup('email', ...)` learns whether an account exists and reads its name, language and time zone: only the sign-in code may call it, and it limits
the rate. `app.lookup_public` is reserved for public status pages (T-023).

### Access scope: NULL never means "everything"

`memberships`, `invites` and `api_tokens` store `scope_kind` ('all' or 'list') next to `env_scope`; both are NOT NULL without a default and a
CHECK ties them (an 'all' row has an empty list). core's `envScope` is made only by `toEnvScope`: ('all', []) is `null`, ('list', ids) is
`ids`, everything else throws, so an outer join without a match, `array_agg` over nothing or a forgotten column never widens access. Write with
`fromEnvScope`. `loadMember(scope, userId, lock)` reads role and scope of a member or an inviter: a transaction that writes because of a right
reads that right with 'share' or 'update'. `loadServiceEnvIds` is always a list, disabled environments included. `checks.env_ids` stays
nullable as in DATA_MODEL (NULL = the environments of the service): read it from the row of the check only, never through an outer join.

**After a deletion.** An array has no foreign key: triggers check every element that is NEW against the rows of the same company (`env_ids` of a
check against the environments of its service), under row locks like a foreign key. An element that was there before stays: it grants
nothing and runs nothing, and it does not block other edits. The scope of an invite and of a token cannot be changed, so whoever uses it
reads it through `intersectEnvScope`, which drops deleted environments and only ever narrows. A check cannot be left without any environment or
location by the database; what the API does then, and with an invite that lost an environment, is open (Q-62).

### Idempotency-Key

`idempotency_keys` (company and actor) and `account_idempotency_keys` (account), keyed by the SHA-256 of the key; `request_hash` tells a replay
from another request under the same key. Insert the row first: a second request waits for the first transaction and then finds it. `completed_at`
NULL means "running". An answer is nullable: which answers are stored and what a replay without one returns stays open (Q-54). An answer that
carries a one-time secret (a new API token, an agent token, the URL of a heartbeat) is never stored in clear: not at all, or as an envelope of
`@dozor/crypto` (Q-54). `response_body` is left out of `toJSON` and of printing, like a hash. The policy separates companies only; that the key
of one person or token is not found by another is the lookup of the API by `actor_type` and `actor_id` (Q-54). Calls without an account (sign-up,
login) have no table, there is nobody a key could belong to. Expired rows are ignored and deleted by the caller.

### Times

Every time is `timestamptz(3)`: JavaScript has milliseconds, and a cursor or a comparison built from a finer time skips rows or never matches.
Defaults and triggers truncate, so a time is never in the future. A value the API computes in SQL (`now()`) is rounded by Postgres: use
`date_trunc('milliseconds', now())`.

### Other decisions

- `audit_log.org_id` is NOT NULL. Actions without a company (auth, me) go to `account_audit_log`, keyed by the user. A nullable `org_id` would
  need a policy with an exception, and one mistake in it shows the rows of everybody. The same for idempotency keys.
- Secrets only as envelopes of `@dozor/crypto` (a CHECK verifies the frame of format v1), tokens only as 32-byte hashes, passwords as argon2id,
  short codes as argon2id or a keyed MAC. The heartbeat token is a hash plus an envelope; `config` cannot have a key `token`.
- `toJSON`, `JSON.stringify` and printing an instance leave out every column named `*_hash`, `*_enc`, `*_mac` and `response_body`. Reading one by name, `get()` of one
  attribute and `raw: true` give it. T-025 builds audit diffs from `toJSON` only.
- `service_envs.base_url` is `http(s)://host[:port][/...]` or `host[:port]`, also several with commas; nothing else is stored. `address_via`: http://,
  IP addresses and host names with `_` are stored only as 'agent', and an http check from the cloud cannot use such a row (two triggers, both lock
  the service). This is the second line: the rules belong to core/config, the decision at the moment of the request to the checker (SSRF).
- Models name only `id` as primary key (`findByPk(id)` works); classes are made per client, so two clients in a process do not share them.
  Therefore `upsert` and `updateOnDuplicate` cannot work (Postgres has no unique index on `id` alone). `findOrCreate` is refused (it creates a
  function); use `savepoint` with `create`. `sync`, `drop`, `truncate` are refused.
- Lock order for code that changes checks, addresses and services together: the service row first, several services sorted by id, and a retry of
  `deadlock`. `UPDATE checks` against `DELETE services` and two bulk imports in different order can deadlock otherwise.
- A row larger than a CHECK allows (1 MiB of audit diff, check config or stored answer) fails the whole transaction: truncate a diff before it.
- Uniqueness of names ignores case and NFC like core/config. It depends on LC_CTYPE of the database; the frame refuses a database without letters
  outside ASCII.

### Errors

`DbError` has `code`, `sqlState`, `constraint`, `table`, `column`: names and codes, no values, no `cause`. Driver errors lose their text before
Sequelize sees them, so errors caught INSIDE a callback have no values either. An application error that wraps a database error is replaced.

### What a caller can still do wrong

| Mistake | Who notices |
|---|---|
| forgets `transaction` | the client: `outside_scope` |
| a raw query with string concatenation (SQL injection) | cannot change company, run a second statement, lock or keep anything on the session, but reads and writes inside the company and may run until the timeout. A lint rule for non-literal `query(...)` would help |
| passes a wrong `orgId` (from the request instead of the session and membership) | nobody here. T-025: one place makes the id, `loadMember` first. Lint cannot see it |
| uses the transaction of an outer scope inside an inner one | works in the OUTER company. Lint: shadowed or captured `transaction` |
| nests scopes on a small pool | a timeout of the pool, never a mix |
| `db.lookup` with a value that is not exact | nothing matches |
| reads `envScope` without `toEnvScope` | lint: forbid `.envScope` outside access-loaders |
| imports `pg` or `sequelize` directly and opens its own connection | RLS: sees nothing. Lint: forbid both imports outside this package (worth adding) |
| creates the client with the system role | the client refuses (`wrong_role`) |
| a hostile process that has the password of dozor_app | can set any context: RLS protects from mistakes, not from stolen credentials |

## Migrations

`migration(__filename, { up, down })` of `config/migration.cjs` runs everything in ONE transaction as `dozor_owner` (anybody else is refused) under
an advisory lock, with a lock timeout of 10 s that also covers waiting for that lock; errors are printed without values. A failure leaves
nothing. Files are `.cjs`, plain SQL. There is no form without a transaction: `CREATE INDEX CONCURRENTLY` and `refresh_continuous_aggregate` cannot
run here, continuous aggregates are created WITH NO DATA.

**Once.** Each migration leaves its name in `migration_marks` in the same transaction, under the lock; a second run is refused. The table goes
away with the last `down`.

**A migration that is applied but not listed.** sequelize-cli writes `SequelizeMeta` after the commit, so after a crash exactly between the next
run is refused with "is already applied". Check that the schema is complete, then `INSERT INTO "SequelizeMeta" VALUES ('<file>.cjs')` as
`dozor_owner`. The other way round (listed, but taken back) delete the row.

**Never changed.** The SHA-256 of each file's steps is recorded in the area and compared by a unit test. A step written as SQL text is hashed as
the helpers produced it, so an edit of the file or of a helper that makes text (`label`, `envelope`, `rls`, ...) is red. A step written as a
function is hashed by its own source only: a helper it calls (`withoutForce`) is not covered, so keep such steps short and their SQL inside
the file.

### Backfills and constraints

FORCE also filters `dozor_owner`, with or without `app.org_id`. The frame sets `row_security = off`, which bypasses nothing: every statement that
RLS would filter is an error (42501). Without it an UPDATE would change nothing and succeed, and `ADD FOREIGN KEY` or `VALIDATE CONSTRAINT` over
filled tables would be stored as valid over rows that violate it. For all of them use

```js
async (q) => withoutForce(q, ['checks', 'services'], (run) => run('ALTER TABLE public.checks ADD CONSTRAINT ...')),
```

FORCE is lifted and restored inside the transaction of the migration, under the ACCESS EXCLUSIVE lock of ALTER TABLE, so nobody else sees the
table without it and a failure restores it. Name every table the statements and their triggers read or write. The lock is held until the end: a
long backfill of `audit_log` stops the API, do it in portions in several migrations.

An ordinary view runs with the rights and the RLS of its OWNER: a view of `dozor_owner` that reads a FORCE table gives nothing to anybody, and one
owned by `dozor_system` would show every company.

## Adding an area (T-023)

`src/models/<area>/area.ts` exports `area: Area` (`src/client/area.ts`); every test finds it by directory, no other file changes. It declares tables,
views, sequences, tables without RLS (a hypertable is in `tables` and in `withoutRls`, never with a grant for `dozor_app`), columns that look like
secrets and are not, unique indexes across companies, schemas of chunks and the grants Timescale copies there, closed lists, models, recorded
expressions and migration hashes (`node --experimental-strip-types config/record.mjs <slot> <regular expression>`, read before copying), and a
`fixture` with rows: the isolation tests run over every declared table and view, one without rows is red. `extension.integration.ts` proves it
with a throwaway area (sequence, push token, hypertable with chunk, aggregate and view, three-column foreign key, closed list).

## Deviations from DATA_MODEL

| DATA_MODEL | Here | Why |
|---|---|---|
| users.password_hash, totp_secret_enc | `user_credentials` | members of a company may read each other's users row |
| `users`, `sessions` without RLS | RLS by user | they are regional tables now (Q-10) |
| policy `current_setting('app.org_id')::uuid` | missing or empty gives no rows | the setting is empty, not missing, after its first use |
| PK `id` | `(org_id, id)` | composite references, no oracle |
| timestamptz | timestamptz(3), truncated | precision of JavaScript |
| memberships, api_tokens: env_scope null | `scope_kind` and NOT NULL list | NULL would widen access by accident |
| invites without env_scope | `scope_kind`, `env_scope` | the API sends it |
| invites.role | without owner | ownership is transferred, not invited (contract) |
| invites.invited_by, api_tokens.created_by | member of the company, NULL when the person leaves | Q-51, Q-39; contracts: `created_by` has to become nullable |
| memberships | an owner is never limited; a team is 1 to 80 characters, at most 20 | core/config; contract |
| sessions | token_hash, token_expires_at, client (null, Q-46), created_at, expires_at | needed for sign-in |
| users | email_verified_at | confirmation by code |
| api_tokens | mask, created_at; a scope once | the list shows it. `mask` of crypto has 18 characters for `dz_ci_`, the contract's `prefix` 16: contract follow-up |
| created_at of memberships, invites, agents, service_deps, secrets; updated_at of users, orgs, org_settings, secret_values | added | lists and audit |
| audit_log | env_id; account_audit_log | API filter by environment; actions without a company |
| service_envs, service_deps, secret_values without org_id or id | org_id; secret_values.id, created_at, updated_at | RLS; a NULL env_id cannot be part of a primary key |
| service_envs | address_via; closed forms of base_url | Q-39, Q-51 |
| service_deps | confirmed_at | Q-39 |
| checks.config.token | heartbeat_token_hash, heartbeat_token_enc | Q-42 |
| checks.env_ids | NULL or not empty (the contract allows an empty list: contract follow-up) | core/config |
| checks.run_from | empty exactly for heartbeats | a heartbeat has no location |
| check severities, kinds, managed_by and so on without CHECK | CHECK lists | equal to the contracts |
| environments | name unique in the company (case, NFC); oncall_enabled NOT NULL without default | core/config; the value is not decided, the API gives it |
| environments: key, name | the wider bounds of the contracts (key 1 to 40, name 120); core allows 2 to 16 and 40 (Q-62) | the API is stricter |
| slug, environment key, service name | never in the form of a uuid | `{org}` and others are "id or name" |
| users.locale, users.timezone | NOT NULL, no default | Q-62 |
| orgs | deletion_requested_at | X2: deletion after 7 days |
| bounds of device (200), user_agent (512), version (64), subject (255), action and object_type (100), object_id (200), challenge (16 to 128) | CHECK | unbounded input; the challenge has to be unguessable |
| check config, audit diff, stored answer | at most 1 MiB | the largest config of the contract fits |
| not there | org_settings (mfa_required; sign_in_only null without a grant, Q-14; retention 30 and 400, at least 1, no upper bound and no order, Q-62), email_codes, password_reset_tokens, backup_codes, refresh_tokens, user_identities, pairing_codes, domain_verifications, idempotency_keys, account_idempotency_keys, migration_marks | acceptance, API.md |

There is no table for MFA tickets and OAuth state (T-030): signed values are possible, `@dozor/crypto` has no label for them yet.
