# @dozor/database

Schema, migrations, row level security, the tenant transaction and the Sequelize models. T-022 is the core part (access, environments,
services, checks, secrets, agents, idempotency keys); T-023 adds the rest as `src/models/ops` and `migrations/0002*` (see "The ops area").

## Use

```ts
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { defineCoreModels, findSessionByTokenHash, loadMember } from '@dozor/database/models/core';
import { defineOpsModels } from '@dozor/database/models/ops';

const db = createAppDatabase({ ...parseDatabaseUrl(url), tls: {}, poolMax: 10, acquireTimeoutMs: 5000, connectTimeoutMs: 5000,
  scopeTimeoutMs: 30_000, applicationName: 'api' }, (s) => ({ ...defineCoreModels(s), ...defineOpsModels(s) }));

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

`DOZOR_IT_NESTED_TIMEOUT_MS`: time limit in ms for each nested run of extension.integration.ts (defaults 3600000 for a nested integration run, 600000 for other child runs; the tests derive their own limits from it, and a child over its limit is killed with its process tree); raise it on a loaded machine; a non-positive-integer value is ignored. A full run takes about 3 h on the development laptop.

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

Every scope costs two round trips before its result (T-255, `scope-sql.ts`). The first simple query is `BEGIN ISOLATION LEVEL READ COMMITTED
READ WRITE` plus `set_config` of ALL settings, the unused ones as `''`, and the role check (the expected role, no RLS bypass), before the
callback runs. The callback's statements go one per message with the extended protocol through a filter. The second simple query fuses the
check with COMMIT: `SELECT (CASE WHEN <every setting and current_user as expected> THEN '1' ELSE 'dozor_context_changed' END)::int; COMMIT`,
so a changed context raises 22P02 (`context_changed`), the aborted transaction skips COMMIT, and a COMMIT that Postgres answers with ROLLBACK
is still a failure. Context values never enter the SQL as text: each is the hex of its UTF-8 bytes, decoded on the server, and both
statements are matched against an anchored pattern before a connection is taken. After a timeout, a cancellation or an un-awaited
statement the running statement is cancelled on the server with a cancel request of the protocol (closing the socket alone would let it run
until statement_timeout), and the connection is closed, not reused; otherwise `DISCARD ALL` empties the session (settings, advisory locks, prepared statements,
cursors, LISTEN, temporary tables, sequence cache). The caller does not wait for DISCARD, but the connection goes back to the pool only when
DISCARD answered `DISCARD`; a connection that cannot be emptied is closed. What the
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
`scope_kind` of an invite or a token. Their `env_scope` has U since 0003-95 (T-177) for the scope janitor of the worker, and the trigger
`check_env_refs` lets an UPDATE only narrow it (`NEW <@ OLD`, else check_violation `<table>_env_scope_narrow`).

| Table | dozor_app | dozor_system |
|---|---|---|
| users, user_credentials, sessions, refresh_tokens, email_codes, password_reset_tokens, pairing_codes | S I U | |
| backup_codes | S I U D | |
| account_idempotency_keys | S I U D | S (user_id, key_hash, expires_at) D, expired keys only (0004-06) |
| user_identities | S I D | |
| orgs | S I U | S (id) |
| org_settings | S I U, not `sign_in_only` | S (org_id, retention) |
| environments | S I U D (U also archived_at, 0002-06) | S (org_id, id, archived_at) |
| memberships, invites, api_tokens, domain_verifications, secrets, service_deps | S I U D (invites, api_tokens: U env_scope narrow-only, 0003-95) | |
| idempotency_keys | S I U D | S (org_id, actor_type, actor_id, key_hash, expires_at) D, expired keys only (0004-06) |
| secret_values | S I (org_id, id, secret_id, env_id, value_enc, not_after) U (value_enc, not_after) D; not_after since 0003-03 | |
| services | S I U D | S (org_id, id, type) |
| service_envs | S I U D | S |
| checks | S I U D | S (schedule columns; no config, no heartbeat token) |
| agents | S I U D | S (org_id, id, status, last_seen_at), U (status) |
| audit_log, account_audit_log | S I | |

Nothing for PUBLIC, no default privileges, no SECURITY DEFINER and no executable function outside the seven aggregates of the operator area
(below): trigger functions need no EXECUTE. The extensions leave
326 functions executable by PUBLIC (`src/client/extension-functions.ts`); they belong to the superuser, the owner cannot revoke them. Deletion
of companies, accounts and most expired rows has no grant yet (T-058, Q-62); the columns it needs have an index on `expires_at`. Expired
idempotency keys are the exception (T-358, 0004-06): dozor_system may read the key and its expiry and DELETE, and the trigger
`<table>_delete_expired_only` (function `idempotency_delete_expired_only`) refuses it (42501) any key with `expires_at >= now()`; the
janitor of the worker deletes them an hour past their expiry (apps/worker/src/jobs/janitor).

### Sign-in lookups, before the company is known

| Who asks | Setting | Table | Function of `models/core` returns | Then |
|---|---|---|---|---|
| login, verify, forgot | `app.lookup_email` | users | user id | `db.user` |
| OAuth callback | `app.lookup_identity` | user_identities | user id | `db.user` |
| session, refresh, reset, pairing | `app.lookup_hash` | four token tables | row id, user id | `db.user` |
| API token, agent, invite | `app.lookup_hash` | three tables | row id, company id | `db.tenant` |
| heartbeat | `app.lookup_hash` | checks | check id, company id | `db.tenant` |
| button of a push or Telegram message (ops) | `app.lookup_hash` | ack_tokens | row id, company id | `db.tenant` |
| visitor of a status page (ops) | `app.lookup_public` | status_pages, by slug or verified domain | page id, company id | `db.tenant` |

A hit is not an authentication: expiry, revocation, lockout, one-time use and rights are checked in the scope that follows. Whoever can call
`lookup('email', ...)` learns whether an account exists and reads its name, language and time zone: only the sign-in code may call it, and it limits
the rate. A status page is found by `app.lookup_public` only: its components and states are read in the scope of its company, and the public
answer shows only what the page shows.

### Access scope: NULL never means "everything"

`memberships`, `invites` and `api_tokens` store `scope_kind` ('all' or 'list') next to `env_scope`; both are NOT NULL without a default and a
CHECK ties them (an 'all' row has an empty list). core's `envScope` is made only by `toEnvScope`: ('all', []) is `null`, ('list', ids) is
`ids`, everything else throws, so an outer join without a match, `array_agg` over nothing or a forgotten column never widens access. Write with
`fromEnvScope`. `loadMember(scope, userId, lock)` reads role and scope of a member or an inviter: a transaction that writes because of a right
reads that right with 'share' or 'update'. `loadServiceEnvIds` is always a list, disabled environments included. `checks.env_ids` stays
nullable as in DATA_MODEL (NULL = the environments of the service): read it from the row of the check only, never through an outer join.

**After a deletion.** An array has no foreign key: triggers check every element that is NEW against the rows of the same company (`env_ids` of a
check against the environments of its service), under row locks like a foreign key. An element that was there before stays: it grants
nothing and runs nothing, and it does not block other edits. A NEW element must also not be archived (0003-95). The scope of an invite and
of a token can only be narrowed, by the janitor (it strips environments archived more than 31 days ago; the database refuses any UPDATE that
is not `NEW <@ OLD`), so whoever uses it reads it through `intersectEnvScope`, which drops deleted and archived environments and only ever
narrows. A check cannot be left without any environment or
location by the database; what the API does then, and with an invite that lost an environment, is open (Q-62).

### Idempotency-Key

`idempotency_keys` (company and actor) and `account_idempotency_keys` (account), keyed by the SHA-256 of the key; `request_hash` tells a replay
from another request under the same key. Insert the row first: a second request waits for the first transaction and then finds it. `completed_at`
NULL means "running". An answer is nullable: which answers are stored and what a replay without one returns stays open (Q-54). An answer that
carries a one-time secret (a new API token, an agent token, the URL of a heartbeat) is never stored in clear: not at all, or as an envelope of
`@dozor/crypto` (Q-54). `response_body` is left out of `toJSON` and of printing, like a hash. The policy separates companies only; that the key
of one person or token is not found by another is the lookup of the API by `actor_type` and `actor_id` (Q-54). Calls without an account (sign-up,
login) have no table, there is nobody a key could belong to. Expired rows are ignored and deleted by the caller,
and the janitor of the worker deletes them as dozor_system an hour past their expiry (T-358, 0004-06, see the grants above).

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
  attribute and `raw: true` give it. Audit diffs are not built from `toJSON`: the API (`apps/api/src/app/audit.ts`, `buildDiff`) takes plain before/after snapshots of the object from the caller, keeps only the differing keys, drops secret-looking keys, and replaces a diff over 64 KiB with `{truncated: true}`.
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

## The ops area (T-023)

`src/models/ops`, migrations `0002-01` to `0002-06`: due times, rounds and results of checks, heartbeat signals, schedules with layers,
overrides and swap requests, escalation policies with steps and bindings, incidents with alerts, events and postmortems, maintenance windows,
action tokens, channels, routes, templates, personal contacts, rules and devices, the outbox, status pages with components, updates and
subscribers, SLOs and deploys, and `environments.archived_at` (Q-65). 31 tables, all tenant tables with `tenant` policies, except
`user_contacts` and `devices` (rows of an account, read by every company the person is a member of, like `users`), and the hypertable.
The models: `defineOpsModels` (see Use); rows for core: `toCoreOverride`, `toCoreSwap`, `toCoreOutboxMessage` (integer epoch milliseconds).

### Results: Q-49 variant a

`check_results` is a Timescale hypertable (1-day chunks) WITHOUT row level security: RLS on a hypertable excludes compression and continuous
aggregates and is bypassed through the chunks (T-021). Nobody but the owner has a right on it, its chunks, its compressed chunks, its
aggregates (`check_results_1m`, `check_results_1h`, `uptime_daily`) and their materialization tables, partial and direct views. dozor_app reads
and writes only four views made by ONE template (`ofOrg` in `0002-01-results.cjs`):

```sql
CREATE VIEW public.<x>_of_org WITH (security_barrier) AS SELECT <columns> FROM public.<source>
  WHERE org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid) [WITH CASCADED CHECK OPTION]
```

Nothing without a company, an error for a malformed one; security_barrier keeps any condition of the caller, leaky functions included,
behind the one of the view. `check_results_of_org` takes INSERT (the agent gateway and the worker write in the scope of the company, at most
`MAX_RESULTS_PER_INSERT` = 500 rows a statement with `insertResults`); the check option refuses a row of another company. A view over the
results never joins a table with FORCE RLS (the owner would see nothing there) and is never owned by a role with BYPASSRLS (one grant would
show every company). The owner's policies do the rest: compression after 7 days, raw rows dropped after 30 days, the aggregates refreshed
(real time: the newest buckets come from the raw rows) and kept 30 days (1m) and 400 days (1h, daily).

`src/models/ops/ops.integration.ts` proves it on the migrated slots: the real privileges of dozor_app (`has_table_privilege`,
`has_any_column_privilege`, `has_sequence_privilege`, also through PUBLIC) on every relation of every schema, chunks and compressed chunks made
later included, equal the declared matrix plus `TIMESCALE_PUBLIC_READ`; one grant on a chunk, the hypertable, an aggregate or a
materialization table is red; the views follow the template; leaky conditions; compression, retention and refresh run as the owner's jobs.

**Accepted residual risk (owner, 2026-12-02).** Timescale 2.17 needs USAGE on `_timescaledb_internal` for EVERY role that queries anything
(revoking the PUBLIC grant breaks all queries), so dozor_app keeps it. Its catalog (`TIMESCALE_PUBLIC_READ`, 51 relations of the superuser) and
functions such as `approximate_row_count`, `hypertable_size`, `show_chunks` are open to PUBLIC: a raw connection with the app password sees
metadata of all companies together (chunk ranges, sizes, jobs, approximate row counts), never rows. The product client refuses all of them
(sql-guard: `_timescaledb*` and `timescaledb_*` names, functions not on its list); `ops.test.ts` pins that.

### dozor_system: the scheduler and the outbox relay

- `check_due`: the scheduler claims rows with `FOR UPDATE SKIP LOCKED`, which needs an UPDATE right: it may change `due_at` only. It also adds
  the row of a check that has none (INSERT), so a check made by any path is scheduled. A deleted check takes its row along.
- `outbox`: the relay reads every column (it sends the payload) and moves only the delivery state: `status`, `attempts`, `next_retry_at`,
  `last_attempt_at`, `retry_delay_ms`. The app writes `kind`, `payload`, `max_attempts` and `due_at`; `next_retry_at` is NULL in a new row
  because the app cannot write it. The id is a bigserial (USAGE on `outbox_id_seq` for the app).
- `incidents`: the escalation sweep reads `org_id`, `id`, `status`, `escalate_at` of all companies (index `incidents_escalate_at_idx`) and decides
  each incident in the scope of its company.
- `check_rounds`: the deadline sweep reads `org_id`, `check_id`, `env_id`, `at`, `deadline_at`, `verdict` of all companies, never `expected`
  (index `check_rounds_deadline_idx` on `deadline_at` WHERE `verdict IS NULL`), and decides each round in the scope of its company.
- `environments`: the scheduler and the janitor read `org_id`, `id`, `archived_at` (see archived environments).

### Archived environments (Q-65)

Deleting an environment archives it at once: `environments.archived_at` (migration `0002-06`, NULL = live). The app sets and clears it (restore
within 30 days); a new environment is never archived (no INSERT right on the column). The key and the name of an archived environment stay taken
until the janitor removes it. Skipping archived environments in lists, checks, runs and incidents is the work of the API and the worker, not of
the database: every list query of the API filters `archived_at IS NULL`, and the scheduler skips the environments of a check that are archived
(it reads `archived_at`; `check_due` is per check, so a check whose environments are all archived keeps its due row and runs nothing). The
janitor (T-058) finds the environments archived more than 30 days ago by `environments_archived_at_idx` (`archived_at` WHERE NOT NULL) and
deletes their results, aggregates, per-environment secret values, deploys and maintenance windows; the audit stays. The DELETE rights it needs
for that (and the way to delete rows of the hypertable and of the aggregates of one environment) come with T-058, when its role is chosen.

Migration `0003-95` (T-177): `check_env_refs` refuses an archived environment as a NEW element of a scope or of `agents.env_ids`
(foreign_key_violation `<table>_env_refs`), and `dozor_app` gets UPDATE (env_scope) on invites and api_tokens, narrow-only (see Grants), for
the scope janitor of the worker (`apps/worker/src/janitor/scopes.ts`): 31 days after the archive (as the purge of T-058: a restore inside 30 days never races it), on the database clock, it removes the id
from the scopes of memberships, api_tokens and invites, one statement per table and company, rows held by a request skipped (SKIP LOCKED) and
taken on the next pass, an audit row per changed row.

### Incidents and escalation

`one_open_per_check` (one open incident per check and environment) and `one_open_per_agent` (per agent and environment) are the preconditions
of core/incidents. Q-56, owner answer A: the escalation policy is copied into the incident when it opens (`escalation_policy_snapshot`, NOT
NULL, a JSON object of at most 64 KiB, written once: the app has no UPDATE on it) together with `escalation_plan_base`; `policy_id` stays for
display. The column always holds a copy that core/oncall `readSnapshot` accepts: `{}` is no copy (`readSnapshot` refuses it and the escalation
would retry it as "unknown" for ever). An incident that no policy matches stores the fallback of Q-40, "when nobody is on call the alert goes
to the company admins": a copy with `policyId` `admins`, version 0, no repeat, one level whose targets are the admins as `user` targets, and
`policy_id` NULL (`adminsSnapshot` of the fixture; a proposal for T-050, which builds it). The app
never deletes an incident and never changes what opened it (number, kind, environment, root, agent, start). `number` is not made by the
database: the API takes the next one, a collision fails on `incidents_number_key` and is retried.

### Decisions and risks of the ops area

- The 1-minute aggregate is kept 30 days, not 400 as DATA_MODEL says for aggregates: the 1h and daily ones are kept 400 days.
- `uptime_daily` cuts days in UTC. Days in the time zone of a company are built from `check_results_1h`.
- p95 of latency is approximate: `latency_histogram` of the 1h and daily aggregates has 100 buckets of 100 ms up to 10 s.
- Late results are not materialised: a result older than the refresh window (2 hours for 1m, 3 days for 1h, 7 days for daily) is never added to
  an aggregate whose watermark has passed it. A long backlog of an agent is lost from the aggregates.
- Retention is one value for all companies (Q-62, owner 2026-12-03): raw results 30 days, the 1h and daily aggregates 400 days. The
  retention columns of `org_settings` do not change it. Ended sessions and used or expired tokens (90 days, also `ack_tokens`) are deleted by
  the janitor (T-058) along the indexes on `expires_at`.
- Lists of ids are checked by triggers for NEW elements only, like those of core: `service_ids` (windows, components, SLOs) against services,
  `schedule_layers.members` against memberships, `subscribers.component_ids` against the components of the page. jsonb references (policy
  targets, SLI checks) are not checked.
- No foreign key from incidents to checks, services and agents (`root_check_id`, `root_service_id`, `agent_id`): an incident outlives them, and
  the engine finds out by their absence (`escalation_waits` 'deleted_check'). No foreign key from results to checks either: a cascade would
  rewrite chunks; the retention drops them.
- `at` of `status_updates`, `deploys` and `heartbeat_runs` is the time of the database, not the time of the engine. `at` of `incident_events`
  is the time of the database by default; since 0004-21 (T-196) dozor_app may insert it, and the incident engine of the worker writes the
  instant it decided at (the clock of its incident row), while the API, the janitor and the notifier's notes keep the default.
- A status page domain is unique only once verified (`status_pages_custom_domain_key` is partial): an unverified claim blocks nobody. A
  verification belongs to its domain: when `custom_domain` changes, `domain_verified_at` becomes NULL unless the same UPDATE sets a new time
  (trigger `status_pages_domain`); repeating the old time is not a new verification.
- A decided round keeps its verdict: `check_rounds_verdict_once` refuses a change of a non-null verdict (23514), on top of the compare-and-set
  of the engine.
- A channel config holds references to secrets, never values: a key at any depth whose name contains secret, token, password, hmac, api_key or
  apikey, or authorization (any case) must hold `{"secret": "<name>"}` and nothing else, and `secret` is refused at the top level
  (`notification_channels_config_check`, a jsonpath). It is a second line: the contracts (`SecretRef`) are the guard, a value under an innocent
  key passes the database.
- A device push token is unique per account (`devices_push_token_key` on `user_id, push_token`), not globally: when a person signs out of the
  app or another account signs in on the same device, the API must delete the row of the previous account, or that account keeps getting the
  pushes of its companies on a device it left (T-054, T-030).
- The database allows a swap request from a person to themselves; core/oncall refuses it (the fixture needs one member only).
- Q-40: one person is never in both layers at once: `schedules.same_person_both_layers` is a boolean, false by default (core/oncall
  `samePersonBothLayers`: false = 'forbid'). The database stores `true` too; the API and the contracts refuse it (T-060). Q-19:
  `escalation_policies.repeat_pause_min` is per policy, 0 to 1440 minutes, 15 by default.
- Growth for the janitor and the worker (T-058). `check_rounds` gets a row per check, environment and round (every 30 s at the shortest) and
  `heartbeat_runs` one per signal: nothing deletes them yet; the app has DELETE on both, and the worker or the janitor must prune decided
  rounds behind the cursor and old signals. `outbox` grows by every message and cannot be purged at all: nobody has DELETE on it; the janitor
  needs that right (for sent and dead rows) when T-058 decides its role.

## The operator area (T-197; Q-98, Q-24)

`src/models/operator`: the data of the operator panel (apps/admin, BUSINESS_LOGIC 12, mockups Q4 and Q5). Migrations 0004-24 (tables) and
0004-25 (aggregates). Two more roles, provisioned outside the migrations (`infra/dev/operator-roles.sql` via `db.sh roles`,
`infra/prod/postgres/roles.sql`), before 0004-24:

| Role | Attributes | Rights |
|---|---|---|
| `dozor_operator` | LOGIN, NO BYPASSRLS | CONNECT, USAGE; the operator tables below; EXECUTE on the seven `stats_*` functions. No right on any table of a company or an account. Client: `createOperatorDatabase` (scope `operator(operatorId)`, context `app.operator_id`; `lookup(credentialHash)`) |
| `dozor_stats` | NOLOGIN, NO BYPASSRLS, no password | USAGE; owns the seven functions; SELECT of exactly the columns they read (`STATS_READS` of access.ts) through one policy per table, `stats_read FOR SELECT TO dozor_stats USING (true)` |

The only role membership of the product: `dozor_owner` is a member of `dozor_stats` WITH ADMIN FALSE, INHERIT FALSE, SET TRUE. SET is what
`ALTER FUNCTION ... OWNER TO dozor_stats` needs; with INHERIT FALSE the owner gets none of its rights and none of its policies (tested:
the owner cannot run an aggregate and still sees nothing under FORCE). dozor_stats has CREATE on the schema only inside the transaction of
0004-25. The catalog test allows exactly this membership, exactly these functions (`definers` of the area: SECURITY DEFINER, owner
dozor_stats, EXECUTE for dozor_operator only, `search_path=pg_catalog, pg_temp` and no other setting, body recorded) and exactly these
policies and columns; anything else is red, an undeclared SECURITY DEFINER function first of all.

| Table | dozor_app | dozor_system | dozor_operator |
|---|---|---|---|
| operators | | | S, I (id, name, credential_hash), U (name, credential_hash, disabled_at); no D |
| operator_audit_log | | | S, I (not `at`); only rows with `operator_id = app.operator_id`; a trigger refuses UPDATE, DELETE, TRUNCATE to everybody |
| abuse_flags | | | S, I (org_id, flag; created open), U (cleared_at, cleared_by: both or none; only an open flag or one cleared by this operator) |
| org_signups | I (org_id, ip), tenant; never S | S (org_id, created_at) D, rows older than 90 days only | |

- **operators** is separate from users (Q-24): the credential is stored as its SHA-256 (32 bytes, unique). How an operator signs in, and
  whether a disabled one is refused, is T-198: the database does not look at `disabled_at`. The policies guard against the wrong scope,
  not against a stolen password: any id in `app.operator_id` may insert an operator, which is how the first one is made.
- **operator_audit_log** has no retention and no foreign key on `org_id` (the entry outlives the company).
- **org_signups** replaces `orgs.created_from_ip` of Q-98: every member may read every column of orgs, so the address has a table of its
  own. The API writes it with `recordSignup(scope, remote)` in the transaction that creates the company (`signupAddress` maps
  `::ffff:a.b.c.d` to IPv4; a CHECK refuses the mapped form and networks). Deletion: `deleteExpiredSignups(systemScope, limit)` deletes up
  to `limit` rows older than 90 days (`SIGNUP_ADDRESS_DAYS`), and the trigger `org_signups_delete_expired_only` refuses dozor_system
  (42501) any younger row whatever the statement says; a cascade from orgs runs as the owner and is not refused. **Calling it from the
  janitor of the worker is a separate task**; until then the rows stay.
- **The aggregates** (`stats.ts`, typed wrappers): `statsTotals`, `statsCompanies` (pages by id, 1 to 500), `statsCheckLoad`,
  `statsDeliveries`, `statsOutbox`, `statsHealth`, `statsSignupSignals`. They return counts, times, and the id, name, slug, region and
  creation time of a company; never a person, an address, a check or a payload. The meaning of each number is in the header of
  0004-25. Not decided by the database and left to the caller (T-198, T-207): which active the panel shows (both measures are given),
  the thresholds of noisy, inactive and suspicious, the first window of a company. Port scans and the worker's queue depth are not in
  the database. outbox.payload is the one wide column dozor_stats reads (source and channel of a delivery).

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
| secret_values | not_after (0003-03): earliest expiry of a `ca_cert` bundle, NULL for every other type and for rows written before 0003-03 (the API fills those lazily, T-169); `updated_at` moves only on `value_enc`, by an UPDATE that sets it (trigger `secret_values_touch` is `BEFORE UPDATE OF value_enc` since 0003-03) | lists show the CA expiry without decrypting; writing the expiry back is not a rotation |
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
| check_results.ok | `outcome` 'ok', 'fail', 'no_data'; `round_at` | core/incidents: three-valued outcome, the round of the result |
| check_results with RLS by org_id | no RLS, no right of the app, views by app.org_id | Q-49 variant a |
| aggregates kept 400 days | 1m 30 days, 1h and daily 400 days | size |
| incidents | kind, agent_id, escalation_level, last_step_at, last_alert_at, escalation_waits, maintenance, grouped_into, opened_round_at, closed_round_at, escalation_policy_snapshot, escalation_plan_base | core/incidents, Q-56 A |
| schedules | anchor_date (its weekday is handoff_dow, ISO 1..7), same_person_both_layers (false by default) | Q-32, Q-40 |
| schedule_overrides | kind, swap_id (text), created_at; created_by NULL when the person leaves | core/oncall, Q-44 |
| escalation_policies | version, repeat_pause_min (0 to 1440, 15 by default) | core/oncall, Q-19 |
| not there | oncall_vacations (0004-26): one calendar per company, half-open instants [starts_at, ends_at), at most 731 days, the member FK drops a person's vacations when they leave; overlaps of one person refused by the API under the company lock | Q-106 resumed 2026-12-31, T-263 |
| outbox | due_at, last_attempt_at, retry_delay_ms | core/notify |
| environments | archived_at, index for the janitor | Q-65 |
| check_rounds | the verdict is written once (trigger); the deadline sweep reads the keys (dozor_system) | core/incidents |
| status_pages | the verification is reset when the domain changes (trigger) | a verified domain must not move to another domain |
| incident_alerts | wake | Q-28 |
| user_rules | primary key (org_id, user_id, severity), a member of the company | the notifier works per company |
| devices.push_token | plain, exempted (notSecret) | the address of a device, useless without the keys of the push service |
| not there | check_due, check_rounds, round_cursors, heartbeat_runs, swap_requests, ack_tokens | acceptance of T-023 |
| not there | org_settings (mfa_required; sign_in_only null without a grant, Q-14; retention 30 and 400, at least 1, no upper bound and no order, Q-62), email_codes, password_reset_tokens, backup_codes, refresh_tokens, user_identities, pairing_codes, domain_verifications, idempotency_keys, account_idempotency_keys, migration_marks | acceptance, API.md |

There is no table for MFA tickets and OAuth state (T-030): signed values are possible, `@dozor/crypto` has no label for them yet.
