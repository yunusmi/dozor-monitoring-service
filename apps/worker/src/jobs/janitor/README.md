# Janitor (T-058)

Closes orphaned incidents and deletes what the retention rules say is over. No leader: dozor_system finds companies and archived
environments, dozor_app changes rows in the scope of one company, every statement bounded and `SKIP LOCKED` (see `statements.ts`),
except `heartbeat_runs`: dozor_app has no UPDATE right there, which a row lock needs, so its DELETE locks rows itself and a second worker
waits for one bounded statement and then deletes nothing twice. Granting `UPDATE (event)` would allow SKIP LOCKED there too.

| File | What |
|---|---|
| `params.ts` | answered values with their source; the open heartbeat window has no value (required, checked) |
| `statements.ts` | every statement, one per step; retention deletes use a strict `<` (a row exactly at the cutoff stays), orphans and archived environments `<=` (see the file) |
| `tasks.ts` | one bounded step per function, in the caller's tenant transaction |
| `janitor.ts` | the timer, the company and environment cursors, counting after commit, errors per step |

## Rules

| What | Rule | Kept anyway |
|---|---|---|
| Orphaned incident | open check incident whose check is deleted, switched off in the environment or no longer runs there, last sign at least `orphan_close_days` of the environment old (alert rules, T-339; 7 days when never set): core `decideOrphanClosures` (resolved, reason `orphaned`, timers off, no outbox) | |
| Incident open too long | open incident (any kind) started at least `max_open_days` of its environment ago (alert rules, T-339; null or never set: no limit): the same closing as an orphan (core has no reason of its own for the age: the event says `orphaned`) | |
| `check_rounds` | decided, behind the cursor, older than 30 days (Q-62 raw results) | the newest 60 decided rounds per check and environment (engine window); undecided rounds |
| `heartbeat_runs` | older than the window (OPEN, no value) | exactly what the heartbeat sweep reads: the newest signal of each event per check and the first start of the run in progress (later starts of that run go, T-330) |
| `ack_tokens` | expired or used more than 90 days ago (Q-62) | |
| `invites` | expired or accepted more than 90 days ago (Q-62) | |
| archived environment | archived 31 days ago or earlier (Q-65 "more than 30 days"): its per-environment secret values; remembered with its `archived_at` and not visited again only when, after a short step, a read without a lock finds no value left (a value skipped as locked keeps it on the list, T-330) | the environment row (see below) |
| `idempotency_keys`, `account_idempotency_keys` (T-358) | `expires_at` more than an hour (`IDEMPOTENCY_KEYS_GRACE_MS`) before the database clock, completed or still marked in progress; as dozor_system across companies and accounts | a key exactly at the cutoff or younger |
| `org_signups` (T-461, Q-98) | the address a company was created from, older than 90 days by the database clock (`deleteExpiredSignups` of `@dozor/database/models/operator`, `SIGNUP_ADDRESS_DAYS`); as dozor_system across companies, oldest first, the last task of a tick, `stepsPerTask` x `rowsPerStatement` rows at most | 90 days or younger: trigger `org_signups_delete_expired_only` refuses dozor_system such a row whatever the statement says |

Why 31 and not 30 days: the API restore checks `isRestorable(archivedAt, now)` with the app clock taken before it waits for the
environment lock, while the purge uses the database clock under `FOR SHARE`. At exactly 30 days a restore could wait for a purge and then
succeed on an emptied environment; the extra day keeps every purge far from any restore that can still be accepted.

The "last sign" of an orphan is the newest of: incident start, last failing round, round cursor of the check in the environment, newest
audit entry on the check or its service. The deletion time itself is not stored; an `orphaned_at` would make it exact.

## Idempotency keys (T-358)

The API writes `expires_at` = its clock + 24 h (`IDEMPOTENCY_TTL_MS`, apps/api/src/app/idempotency.ts) and replays a key while
`expires_at` is after its clock; the janitor reads only that column, so the TTL has one source. The hour of margin covers a database clock
ahead of an API clock and a request that started just before the expiry. Migration 0004-06 gives dozor_system SELECT of the key columns and
`expires_at` and DELETE, nothing else; trigger `<table>_delete_expired_only` refuses dozor_system any key with `expires_at >= now()`
(42501). With no UPDATE right there is no SKIP LOCKED: the DELETE locks its rows itself (as `heartbeat_runs`), in the order of
`(expires_at, primary key)`, so a second worker waits for one bounded statement and deletes nothing twice. The indexes on `expires_at`
exist since 0001-04. A tick deletes at most `stepsPerTask` x `rowsPerStatement` keys per table (default 10 x 500 a minute).

## Alert rules (T-339)

`companyLifecycle` reads once per company and tick (in the tenant transaction of the first step that needs it; the orphans and the
age steps share it, a change applies from the next tick) the company defaults and every environment with its override
(`LIFECYCLE_RULES_SQL`) and resolves them like the incident engine (interim -> defaults -> override, incidents/alert-rules.ts); the
interim orphan days are the janitor's answered 7 days. An unusable stored document leaves its environment (or, for the defaults, every
environment) on the interim values and is logged as `janitor.alert_rules_unusable` with part and field only. The statements take
per-environment cutoffs as arrays (`envCutoff`), and core decides each group of the same days again.

## Wiring and throughput (T-260)

`src/worker.ts` starts it with the scheduler (`WORKER_SCHEDULER=on`), with the heartbeat window from `JANITOR_HEARTBEAT_RUNS_DAYS`
(INTERIM Q-120, 30 days) and a scope timeout of 20 s per statement, and awaits `stop()` with the other producers.

- A tick visits companies after a cursor, page by page (`companiesPerTick`), until its time budget (`budgetMs`, default 30 s) is spent;
  the first company of a tick is always visited, and a short page ends the pass (the next tick starts at the beginning).
- `rounds` goes on past `stepsPerTask` while it comes back full and the budget lasts (at most 1000 steps per company and tick).
- A stop ends the tick after the statement in flight: no further step, page of companies or list of archived environments starts, and
  the cursor stays at the last company finished: the company the stop cut is taken again by the next start, also when it was the last
  of a short page (T-330).

## Review minors of T-058 (T-330)

| Minor | Now |
|---|---|
| Heartbeat prune quadratic for start-only jobs | the newest end signal, the newest start and the first start of the run in progress are looked up once per check, not per row; a run's later starts are deleted, so a start-only job no longer piles up rows that every pass reads again. Each of those lookups names one event and is one descent of `heartbeat_runs_event_idx` (org_id, check_id, event, at DESC; migration 0004-10, T-192), also the newest end signal (the greatest of the newest ping, finish and fail) and the newer signal an end asks for; before it they walked back along the log of the check to the newest signal of their kind |
| Purged archived environments visited every pass | remembered per process (`orgId/id` with `archived_at`, at most `MAX_PURGED_ENVS` = 100 000; when full, only the excess is visited each pass, nothing is forgotten), and only once `ARCHIVED_ENV_VALUES_LEFT_SQL` (a plain read without a lock, in the transaction of the short step) finds no value: the delete is SKIP LOCKED, so a short page is no proof (review r1). An environment not found under its lock, a failed step, one still full after `stepsPerTask`, or one with a value another transaction held is visited again. A restart visits each once more |
| A page of corrupt incidents blocks later ones | orphans and `max_open` walk the incidents of a company by id: a full page goes on after its last incident, past `stepsPerTask` while the budget lasts; a walk cut by the budget or a stop goes on there at the next visit (`#walks`, one entry per cut company and walk); a short page ends it |
| Stop mid-tick moves the company cursor | the cursor moves only past a company whose tasks all ran (see above) |
| Re-enable race | accepted and documented at `ORPHANS_SQL`: a switch-on committed between the read and the closing does not stop it; the next failing round opens a new incident. Pinned by an integration test |
| Missing tests | env_ids exclusion, a round ahead of the cursor, two workers on `heartbeat_runs`, the newest fail kept, a resolved incident ignored (janitor.integration.ts) |
| Integration tick over every company of the slot | the tick cases hand the janitor only their own companies (`ownCompanies`); the idempotency keys stay across companies (they delete only keys an hour past their expiry) |

## Retention grants (T-329, migration 0004-19)

| Rule | Role | Statement | Guard in the database |
|---|---|---|---|
| Sessions, refresh tokens, password reset tokens, pairing codes, email codes: 90 days after they ended (expired, revoked, used or consumed; Q-62) | dozor_system, across accounts | `pruneAccountTokensSql`, along `<table>_ended_idx` | `<table>_delete_ended_only` refuses a row that did not end 90 days ago; SELECT only of `id`, `expires_at` and the end columns. A used (rotated) refresh token has not ended: it stays until it expires or is revoked, because its reuse ends the session |
| Audit log: 365 days (Q-62 item 3), per company; the newest `service_dep` / `agents.trafficDep` entry per object is kept (T-401) | dozor_system, company named in every statement | `PRUNE_AUDIT_LOG_SQL`, along `audit_log_at_idx` | `audit_log_delete_expired_only`; SELECT only of `org_id, id, action, object_type, object_id, at` |
| Deploys of an environment archived 31 days ago, with its secret values | dozor_app in the company scope | `PURGE_DEPLOYS_SQL` in the purge step | `deploys_delete_archived_only` refuses dozor_app (the API too) a deploy whose environment is not archived more than 30 days ago |

The outbox is never pruned: finished rows (alerts, mails, webhooks) are kept forever (Q-141, owner). dozor_system deletes realtime rows
only, as since 0003-92 (`outbox_delete_realtime_only`, unchanged by 0004-19).

Audit rows of the janitor (Q-62 item 5, source and actor `system`): one per incident it closes (`janitor.incident_close`, diff reason
`orphaned` or `max_open`) and one per purge step that deleted something (`janitor.archived_env_purge`, counts per table). Technical
retention (rounds, signals, tokens, keys, the audit prune itself) writes none: it removes only what ended, and an audit row per batch
would grow the log it prunes.

## Not done (needs grants, a migration or a decision)

- `account_audit_log`: no retention yet (no index on `at` across accounts; Q-62 does not name it separately).
- Company deletion 7 days after `deletion_requested_at` and account deletion (Q-62): dozor_system can read only `orgs.id`; it needs
  SELECT `deletion_requested_at` and DELETE on `orgs` (every tenant table cascades from it? to be checked table by table), and for accounts
  DELETE on `users` plus the pseudonym rewrite of audit entries, which today nobody may UPDATE.
- Archived environments: the 1h and daily aggregates of the results (owner only; raw results are
  dropped by the Timescale retention within 30 days anyway), maintenance windows (they have no environment column).
- The environment row itself: deleting it cascades to `incidents` (and their events), which Q-65 does not list, and needs T-177's scope
  strip first. Not deleted.
- Digest and shift reminders: no digest settings table (T-310), no message kind in the notifier, and no table to remember a sent reminder.
