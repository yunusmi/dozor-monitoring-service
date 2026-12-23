// The statements of the janitor (T-058), each ONE statement so that the rule and the delete see the same snapshot. Every delete:
//  - is bounded: at most $limit rows, chosen in a CTE and locked FOR UPDATE SKIP LOCKED (backend rules: a row you delete takes FOR
//    UPDATE). A row another transaction holds (a request, a second worker) is skipped and found again by a later pass, so two workers
//    split the work instead of waiting for each other or deleting twice (heartbeat_runs and the idempotency keys: see their
//    statements);
//  - states its age rule against a cutoff passed in, computed from the clock of the database by the caller. The retention deletes
//    (rounds, heartbeat runs, ack tokens, invites, idempotency keys, account tokens, audit entries, outbox rows) use a strict `<`: a row
//    exactly at the cutoff stays. Two rules are
//    inclusive on purpose: ORPHANS_SQL (`<=`, exactly what core decideOrphanClosures closes: at - since >= orphanDays) and the archived
//    environments (`<=`, "31 days or more", params.ts ARCHIVED_ENV_PURGE_AFTER_MS);
//  - is idempotent: the DELETE checks the rule again on its own snapshot, and a second run finds nothing more to do. For rounds and
//    heartbeat runs the DELETE re-checks only the age and the verdict, not the keep rules (60 newer decided rounds; a newer signal of
//    the same event, not the first start of the run in progress). That is safe because these conditions only become more true over time: what makes
//    a row deletable is newer rows of its check, which keep being added, and the newest ones are never deletable themselves.
// audit_log (T-329): ORPHANS_SQL reads the times of entries, AUDIT_CLOSINGS_SQL and AUDIT_PURGE_SQL write the janitor's own entries, and
// PRUNE_AUDIT_LOG_SQL (dozor_system) deletes entries past the retention. Nothing else touches it.
import { INCIDENT_COLUMNS } from '../../incidents/rows.ts';

/**
 * The cutoff of the environment of incident `i`: from the arrays `envs` / `cutoffs` (same order, same length) when it is listed there
 * (its value may be NULL: no limit), else `fallback`. array_position, not unnest with a column list: the SQL guard of the database
 * client refuses `x(...)` as an unknown function.
 */
const envCutoff = (fallback: string, envs: string, cutoffs: string): string =>
  `(CASE WHEN i.env_id = ANY (${envs}::uuid[])
          THEN (${cutoffs}::timestamptz[])[array_position(${envs}::uuid[], i.env_id)]
          ELSE ${fallback}::timestamptz END)`;

/** The clock of the database, cut to the precision of the columns (timestamptz(3)). */
export const CLOCK_SQL = "SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at";

/** dozor_system: companies after the cursor $1 (NULL = from the first), $2 at most. */
export const COMPANIES_SQL = 'SELECT id FROM orgs WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2';

/**
 * dozor_system: environments archived before $1, after the key ($2, $3) (NULLs = from the first), $4 at most. `archived_at` tells the
 * janitor whether it already purged this archive (janitor.ts, T-330): a purged environment stays listed (its row is kept).
 */
export const ARCHIVED_ENVS_SQL = `SELECT org_id, id, archived_at FROM environments
  WHERE archived_at IS NOT NULL AND archived_at <= $1
    AND ($2::uuid IS NULL OR (org_id, id) > ($2::uuid, $3::uuid))
  ORDER BY org_id, id LIMIT $4`;

/**
 * The open incidents of company $1 whose check is gone: the row was deleted, or its service is switched off (or has no row) in the
 * environment of the incident, or the check no longer runs there (env_ids). The same reading as the escalation timer
 * (escalation/store.ts checkState) and the API (incidents/escalate.ts).
 *
 * The time of the deletion is not stored, so `orphaned_since` is the LAST SIGN of the check for this incident, whichever is newest:
 * the start of the incident, its last failing round (last_alert_at), the round cursor of the check in the environment (a switched-off
 * check keeps it), and the newest audit entry about the check or its service (the API writes one for a deletion, an edit of env_ids and
 * a service change). Each of them is at or before the moment the check went away, and every newer one only moves the closing later.
 * Only candidates at or past the cutoff of their environment are returned (T-339: the alert rules' orphan_close_days per environment,
 * $4 environment ids with $5 cutoffs = at - days; an environment not listed takes $2, the company's), at most $3, locked FOR NO KEY
 * UPDATE SKIP LOCKED (the key does not change; an incident another transaction holds is taken by a later pass). Only incidents after
 * the id $6 (NULL: from the first): the walk of janitor.ts goes on after a full page, so a page core refuses to read (corrupt rows stay
 * open and come back first) never hides the incidents after it (T-330).
 *
 * Re-enable race (T-058 review, T-330; accepted, not locked against): the check, its service_envs row and the audit entries are read
 * WITHOUT a lock, in the snapshot of this statement. A re-enable (the service switched on again in the environment, the environment
 * put back into env_ids, a check restored) that commits after this read and before the step commits does not stop the closing: the
 * incident is resolved (reason `orphaned`) although its check runs again. Nothing is lost: the closing writes no message, and the next
 * failing round of the check opens a new incident through the engine. Taking FOR SHARE on the check and service_envs rows would close
 * the window but make every edit of a check or service wait for the janitor, and a deleted check has no row to lock. The re-enable
 * itself (an audit entry, a newer round) moves `orphaned_since` forward for every later pass. Pinned by janitor.integration.ts.
 */
export const ORPHANS_SQL = `SELECT ${INCIDENT_COLUMNS}, s.orphaned_since, rc.last_round_at
    FROM incidents i
    CROSS JOIN LATERAL (
      SELECT (SELECT r.last_round_at FROM round_cursors r
               WHERE r.org_id = i.org_id AND r.check_id = i.root_check_id AND r.env_id = i.env_id) AS last_round_at
    ) rc
    CROSS JOIN LATERAL (
      SELECT greatest(
               i.started_at,
               i.last_alert_at,
               rc.last_round_at,
               (SELECT max(a.at) FROM audit_log a
                 WHERE a.org_id = i.org_id AND a.object_type = 'check' AND a.object_id = i.root_check_id::text),
               (SELECT max(a.at) FROM audit_log a
                 WHERE a.org_id = i.org_id AND a.object_type = 'service' AND a.object_id = i.root_service_id::text)
             ) AS orphaned_since
    ) s
   WHERE i.org_id = $1 AND i.status <> 'resolved' AND i.kind = 'check' AND i.root_check_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM checks c
         JOIN service_envs se ON se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = i.env_id AND se.enabled
        WHERE c.org_id = i.org_id AND c.id = i.root_check_id AND (c.env_ids IS NULL OR i.env_id = ANY (c.env_ids)))
     AND s.orphaned_since <= ${envCutoff('$2', '$4', '$5')}
     AND ($6::uuid IS NULL OR i.id > $6::uuid)
   ORDER BY i.id
   LIMIT $3
   FOR NO KEY UPDATE OF i SKIP LOCKED`;

/**
 * The open incidents of company $1 (any kind) started at or before the cutoff of their environment (T-339: the alert rules'
 * max_open_days per environment, $3 environment ids with $4 cutoffs = at - days, NULL = no limit; an environment not listed takes $2,
 * the company's, NULL = no limit), at most $5, after the id $6 (NULL: from the first; the walk of ORPHANS_SQL), locked like
 * ORPHANS_SQL. `last_round_at`: the round cursor of the check (closed_round_at).
 */
export const OVER_AGE_SQL = `SELECT ${INCIDENT_COLUMNS}, rc.last_round_at
    FROM incidents i
    CROSS JOIN LATERAL (
      SELECT (SELECT r.last_round_at FROM round_cursors r
               WHERE r.org_id = i.org_id AND r.check_id = i.root_check_id AND r.env_id = i.env_id) AS last_round_at
    ) rc
   WHERE i.org_id = $1 AND i.status <> 'resolved'
     AND i.started_at <= ${envCutoff('$2', '$3', '$4')}
     AND ($6::uuid IS NULL OR i.id > $6::uuid)
   ORDER BY i.id
   LIMIT $5
   FOR NO KEY UPDATE OF i SKIP LOCKED`;

/**
 * The lifecycle rules of company $1 (T-339): its alert_rules defaults (part 'd') and every environment with its override (part 'e'),
 * at most $2 rows. Read in the scope of the company, like the incident engine reads them.
 */
export const LIFECYCLE_RULES_SQL = `SELECT 'd' AS part, NULL::uuid AS env_id, d.defaults AS doc FROM alert_rules d WHERE d.org_id = $1
  UNION ALL
  SELECT 'e', e.id, o.rules FROM environments e
    LEFT JOIN alert_rule_overrides o ON o.org_id = e.org_id AND o.env_id = e.id
   WHERE e.org_id = $1
  ORDER BY 1, 2
  LIMIT $2`;

/**
 * Decided rounds of company $1 older than $2 that have at least $3 newer decided rounds of their check and environment, at most $4.
 * An undecided round is never deleted (the deadline sweep decides it), nor one ahead of the cursor. The candidates are found per round
 * cursor (every decided round has one: a decision moves it) along the primary key, oldest first.
 */
export const PRUNE_ROUNDS_SQL = `WITH target AS (
    SELECT r.check_id, r.env_id, r.at
      FROM round_cursors c
      CROSS JOIN LATERAL (
        SELECT x.at FROM check_rounds x
         WHERE x.org_id = c.org_id AND x.check_id = c.check_id AND x.env_id = c.env_id
           AND x.at < $2 AND x.at <= c.last_round_at AND x.verdict IS NOT NULL
           AND EXISTS (SELECT 1 FROM check_rounds n
                        WHERE n.org_id = x.org_id AND n.check_id = x.check_id AND n.env_id = x.env_id
                          AND n.at > x.at AND n.verdict IS NOT NULL
                       OFFSET $3::integer - 1 LIMIT 1)
         ORDER BY x.at
         LIMIT $4) o
      JOIN check_rounds r ON r.org_id = c.org_id AND r.check_id = c.check_id AND r.env_id = c.env_id AND r.at = o.at
     WHERE c.org_id = $1
     LIMIT $4
     FOR UPDATE OF r SKIP LOCKED
  )
  DELETE FROM check_rounds d USING target t
   WHERE d.org_id = $1 AND d.check_id = t.check_id AND d.env_id = t.env_id AND d.at = t.at
     AND d.verdict IS NOT NULL AND d.at < $2
  RETURNING 1 AS deleted`;

/**
 * Heartbeat signals of company $1 older than $2, at most $3. Exactly what heartbeat/sweep.ts (SNAPSHOT_SQL) reads is kept whatever its
 * age: the newest signal of each event per check (a newer one of the same event must exist), and the first start of the run in progress
 * (`open_start`: the first start at or after the newest ping, finish or fail plus one millisecond, and at or after the creation of the
 * check, cut to milliseconds like the sweep). Every other start goes, also the later starts of a run in progress (T-330).
 * Not quadratic (T-058 review, T-330): the newest end signal, the newest start and `open_start` are looked up ONCE per check (lateral
 * `e`, `f`; only for a check that has a signal older than $2), never per start. The old rule asked per start whether any end signal
 * followed it, which for a job that only ever sends /start scanned every newer row for every row and deleted nothing, so its starts
 * piled up and every pass read all of them again. An end signal still asks for a newer one of its event. Candidates are found per
 * heartbeat check along heartbeat_runs_check_idx (org_id, check_id, at DESC), oldest first; a check keeps only its newest signals and
 * open_start (one per time) in front of its first candidate. Every other lookup names one event and is one descent of
 * heartbeat_runs_event_idx (org_id, check_id, event, at DESC; migration 0004-10, T-192): the newest end signal is the greatest() of the
 * newest ping, finish and fail (greatest() skips nulls: null only when the check has none), not one lookup of `event IN (...)`, which the
 * index cannot answer in the order of time and which walked back along heartbeat_runs_check_idx to the newest end, the whole log of a
 * start-only job; the bound of open_start and the newer signal of an end are index conditions too (leakproof under row level security,
 * migrations.integration.ts holds the plans).
 * The one statement without SKIP LOCKED: a row lock needs an UPDATE right, and dozor_app has none on heartbeat_runs (S I D). The DELETE
 * locks its rows itself; a second worker deleting the same row waits for the first, finds it gone and deletes nothing, so nothing is done
 * twice (the waits are as short as one bounded statement). Signals are only ever inserted and deleted, so no request waits for it.
 * The keep rule only becomes weaker over time (header of this file): a new end signal moves open_start past every older start, a new
 * start changes nothing older, and the janitor never deletes a newest signal or open_start itself.
 */
export const PRUNE_HEARTBEAT_RUNS_SQL = `WITH target AS (
    SELECT h.id
      FROM checks c
      CROSS JOIN LATERAL (
        SELECT greatest((SELECT n.at FROM heartbeat_runs n
                          WHERE n.org_id = c.org_id AND n.check_id = c.id AND n.event = 'ping' ORDER BY n.at DESC LIMIT 1),
                        (SELECT n.at FROM heartbeat_runs n
                          WHERE n.org_id = c.org_id AND n.check_id = c.id AND n.event = 'finish' ORDER BY n.at DESC LIMIT 1),
                        (SELECT n.at FROM heartbeat_runs n
                          WHERE n.org_id = c.org_id AND n.check_id = c.id AND n.event = 'fail' ORDER BY n.at DESC LIMIT 1)) AS last_end,
               (SELECT n.at FROM heartbeat_runs n
                 WHERE n.org_id = c.org_id AND n.check_id = c.id AND n.event = 'start'
                 ORDER BY n.at DESC LIMIT 1) AS last_start
         WHERE EXISTS (SELECT 1 FROM heartbeat_runs y WHERE y.org_id = c.org_id AND y.check_id = c.id AND y.at < $2)
      ) e
      CROSS JOIN LATERAL (
        SELECT (SELECT date_trunc('milliseconds', s.at) FROM heartbeat_runs s
                 WHERE s.org_id = c.org_id AND s.check_id = c.id AND s.event = 'start'
                   AND s.at >= greatest(date_trunc('milliseconds', e.last_end) + interval '1 millisecond',
                                        date_trunc('milliseconds', c.created_at))
                 ORDER BY s.at ASC LIMIT 1) AS open_start
      ) f
      CROSS JOIN LATERAL (
        SELECT x.id FROM heartbeat_runs x
         WHERE x.org_id = c.org_id AND x.check_id = c.id AND x.at < $2
           AND CASE WHEN x.event = 'start'
                    THEN x.at < e.last_start AND date_trunc('milliseconds', x.at) IS DISTINCT FROM f.open_start
                    ELSE EXISTS (SELECT 1 FROM heartbeat_runs n
                                  WHERE n.org_id = x.org_id AND n.check_id = x.check_id AND n.event = x.event AND n.at > x.at)
               END
         ORDER BY x.at
         LIMIT $3) o
      JOIN heartbeat_runs h ON h.org_id = c.org_id AND h.id = o.id
     WHERE c.org_id = $1 AND c.kind = 'heartbeat'
     LIMIT $3
  )
  DELETE FROM heartbeat_runs d USING target t WHERE d.org_id = $1 AND d.id = t.id AND d.at < $2
  RETURNING 1 AS deleted`;

/** Ack tokens of company $1 that expired, or were used, before $2; at most $3. */
export const PRUNE_ACK_TOKENS_SQL = `WITH target AS (
    SELECT id FROM ack_tokens
     WHERE org_id = $1 AND (expires_at < $2 OR used_at < $2)
     ORDER BY expires_at, id
     LIMIT $3
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ack_tokens d USING target t WHERE d.org_id = $1 AND d.id = t.id AND (d.expires_at < $2 OR d.used_at < $2)
  RETURNING 1 AS deleted`;

/** Invites of company $1 that expired, or were accepted, before $2; at most $3. */
export const PRUNE_INVITES_SQL = `WITH target AS (
    SELECT id FROM invites
     WHERE org_id = $1 AND (expires_at < $2 OR accepted_at < $2)
     ORDER BY expires_at, id
     LIMIT $3
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM invites d USING target t WHERE d.org_id = $1 AND d.id = t.id AND (d.expires_at < $2 OR d.accepted_at < $2)
  RETURNING 1 AS deleted`;

/**
 * dozor_system (T-358, migration 0004-06): idempotency keys of every company that expired before $1, at most $2, oldest first along
 * idempotency_keys_expires_idx (ties by the primary key, so two workers lock in the same order). Strict `<`: a key exactly at the cutoff
 * stays. The caller's cutoff is the clock of the database minus a margin (params.ts IDEMPOTENCY_KEYS_GRACE_MS), and the API treats a key
 * as live while expires_at > its clock, so no key the API may still replay is deleted.
 * Without SKIP LOCKED, like heartbeat_runs: dozor_system has no UPDATE right (which a row lock needs) and gets none. The DELETE locks its
 * rows itself and re-checks the age on the row it locked: a second worker waits for one bounded statement and then deletes nothing twice;
 * a request that took the same expired key again (the API deletes it and inserts a new one) is waited for, and its new row is not in the
 * snapshot of the DELETE. Trigger idempotency_keys_delete_expired_only refuses this role any key with expires_at >= now().
 */
export const PRUNE_IDEMPOTENCY_KEYS_SQL = `WITH target AS (
    SELECT org_id, actor_type, actor_id, key_hash FROM idempotency_keys
     WHERE expires_at < $1
     ORDER BY expires_at, org_id, actor_type, actor_id, key_hash
     LIMIT $2
  )
  DELETE FROM idempotency_keys d USING target t
   WHERE d.org_id = t.org_id AND d.actor_type = t.actor_type AND d.actor_id = t.actor_id AND d.key_hash = t.key_hash
     AND d.expires_at < $1
  RETURNING 1 AS deleted`;

/** dozor_system (T-358): the same for the keys of the calls of an account (account_idempotency_keys), by user. */
export const PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL = `WITH target AS (
    SELECT user_id, key_hash FROM account_idempotency_keys
     WHERE expires_at < $1
     ORDER BY expires_at, user_id, key_hash
     LIMIT $2
  )
  DELETE FROM account_idempotency_keys d USING target t
   WHERE d.user_id = t.user_id AND d.key_hash = t.key_hash AND d.expires_at < $1
  RETURNING 1 AS deleted`;

/**
 * Environment $2 of company $1, only while it is archived at or before $3, locked FOR SHARE SKIP LOCKED: a restore (UPDATE of archived_at)
 * waits for the purge that holds it, and a purge never starts on an environment a restore holds. Read under the lock, so a restore that
 * committed first leaves nothing to find.
 */
export const LOCK_ARCHIVED_ENV_SQL = `SELECT id FROM environments
  WHERE org_id = $1 AND id = $2 AND archived_at IS NOT NULL AND archived_at <= $3
  FOR SHARE SKIP LOCKED`;

/**
 * Per-environment secret values of environment $2 of company $1, at most $3 (run only after LOCK_ARCHIVED_ENV_SQL found it). SKIP LOCKED:
 * a value another transaction holds (the API deleting its secret, which may still roll back) is left out, so a short page does NOT
 * prove the environment empty (ARCHIVED_ENV_VALUES_LEFT_SQL does).
 */
export const PURGE_SECRET_VALUES_SQL = `WITH target AS (
    SELECT id FROM secret_values WHERE org_id = $1 AND env_id = $2 ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM secret_values d USING target t WHERE d.org_id = $1 AND d.id = t.id AND d.env_id = $2
  RETURNING 1 AS deleted`;

/**
 * Deploys of environment $2 of company $1, at most $3 (T-329, migration 0004-19; run only after LOCK_ARCHIVED_ENV_SQL found it). dozor_app
 * has no UPDATE right on deploys, so no SKIP LOCKED: the DELETE locks its rows itself, in the order of the id, so a second purge waits for
 * one bounded statement and deletes nothing twice. Deploys are only ever inserted, so no request holds one. Trigger
 * deploys_delete_archived_only refuses this role a deploy whose environment is not archived more than 30 days ago.
 */
export const PURGE_DEPLOYS_SQL = `WITH target AS (
    SELECT id FROM deploys WHERE org_id = $1 AND env_id = $2 ORDER BY id LIMIT $3
  )
  DELETE FROM deploys d USING target t WHERE d.org_id = $1 AND d.id = t.id AND d.env_id = $2
  RETURNING 1 AS deleted`;

/**
 * Whether environment $2 of company $1 still has a per-environment secret value or a deploy (T-330 review, T-329). A plain read WITHOUT a
 * lock, in the transaction of the short purge step after its deletes: it sees the rows that step deleted as gone and every committed row a
 * concurrent transaction holds as still there (a row lock does not hide a row from a plain read). The janitor remembers an environment
 * as purged only when this finds nothing; secret_values and deploys are the only tables the purge deletes from.
 */
export const ARCHIVED_ENV_VALUES_LEFT_SQL = `SELECT 1 AS found FROM secret_values WHERE org_id = $1 AND env_id = $2
  UNION ALL SELECT 1 FROM deploys WHERE org_id = $1 AND env_id = $2
  LIMIT 1`;

// ---- audit rows of the janitor (T-329, Q-62 item 5) --------------------------------------------------------------------------------------

/** Backend rules: an insert that references `orgs` (the audit row) takes FOR KEY SHARE on the company row first. */
export const LOCK_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE';

/** The actor and the source of every audit row of the janitor: a job of the worker (Q-62 answer 5; migration 0003-99). */
export const AUDIT_SOURCE = 'system';
/** An incident the janitor closed: an orphan, or one open longer than max_open_days (diff `reason`). */
export const AUDIT_INCIDENT_CLOSED = 'janitor.incident_close';
/** What the purge of an archived environment deleted in one step (diff `deleted`: counts per table). */
export const AUDIT_ARCHIVED_ENV_PURGED = 'janitor.archived_env_purge';

/**
 * One audit row per incident the janitor closed, company $1, in the transaction of the closing. $2 is a JSON array of
 * `{id, incident, env, before}` (the audit id, the incident, its environment, its status before), $3 the reason, $4 the action, $5 the
 * source. Columns of the API's audit rows: actor `system` without an id, object the incident.
 */
export const AUDIT_CLOSINGS_SQL = `INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  SELECT $1, (e->>'id')::uuid, 'system', NULL, $4, 'incident', e->>'incident', (e->>'env')::uuid,
         jsonb_build_object('before', jsonb_build_object('status', e->>'before'), 'after', jsonb_build_object('status', 'resolved'),
                            'reason', $3::text),
         $5
    FROM jsonb_array_elements($2::jsonb) AS e
  RETURNING id`;

/**
 * The audit row of one purge step of environment $3 of company $1 that deleted something: id $2, $4 secret values and $5 deploys deleted,
 * action $6, source $7. The environment row stays (Q-65), so env_id names it. $3 is cast to uuid in both places: a parameter has one type.
 */
export const AUDIT_PURGE_SQL = `INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  VALUES ($1, $2, 'system', NULL, $6, 'environment', $3::uuid::text, $3::uuid,
          jsonb_build_object('deleted', jsonb_build_object('secret_values', $4::integer, 'deploys', $5::integer)), $7)
  RETURNING id`;

// ---- dozor_system: retention across accounts and companies (T-329, migration 0004-19) ----------------------------------------------------

/**
 * The account token tables with the moment a row ended: the first of its expiry and its revocation, use or consumption (Q-62: kept 90
 * days after that). The expression is the one of the index `<table>_ended_idx`, character for character, so the walk is an index scan.
 * Order: refresh tokens before sessions (a deleted session takes its refresh tokens with it, as the owner, through the foreign key).
 */
export const ACCOUNT_TOKEN_TABLES = [
  { task: 'refresh_tokens', table: 'refresh_tokens', ended: 'least(expires_at, used_at, revoked_at)' },
  { task: 'sessions', table: 'sessions', ended: 'least(expires_at, revoked_at)' },
  { task: 'password_reset_tokens', table: 'password_reset_tokens', ended: 'least(expires_at, used_at)' },
  { task: 'pairing_codes', table: 'pairing_codes', ended: 'least(expires_at, used_at)' },
  { task: 'email_codes', table: 'email_codes', ended: 'least(expires_at, consumed_at)' },
] as const;

export type AccountTokenTable = (typeof ACCOUNT_TOKEN_TABLES)[number];

/**
 * dozor_system: rows of `t` of every account that ended before $1, at most $2, oldest first along `<table>_ended_idx` (ties by id, so
 * two workers lock in the same order). Strict `<`: a row that ended exactly at the cutoff stays. Without SKIP LOCKED, like the idempotency
 * keys: dozor_system has no UPDATE right (which a row lock needs) and gets none; the DELETE locks its rows itself and re-checks the rule on
 * the row it locked, so a second worker waits for one bounded statement and deletes nothing twice. A row the API revives (it never revives
 * an ended row: a revoked session or a used token stays so) would fail the re-check. Trigger `<table>_delete_ended_only` refuses this role
 * a row that is still live. Identifiers come from ACCOUNT_TOKEN_TABLES only, never from input.
 */
export function pruneAccountTokensSql(t: AccountTokenTable): string {
  return `WITH target AS (
    SELECT id FROM ${t.table}
     WHERE ${t.ended} < $1
     ORDER BY ${t.ended}, id
     LIMIT $2
  )
  DELETE FROM ${t.table} d USING target x WHERE d.id = x.id AND ${t.ended.replaceAll(/\b(expires_at|used_at|revoked_at|consumed_at)\b/g, 'd.$1')} < $1
  RETURNING 1 AS deleted`;
}

/** The statement of each account token table, built once (tests compare with these). */
export const PRUNE_ACCOUNT_TOKENS_SQL: Readonly<Record<AccountTokenTable['task'], string>> = Object.freeze(
  Object.fromEntries(ACCOUNT_TOKEN_TABLES.map((t) => [t.task, pruneAccountTokensSql(t)])) as Record<AccountTokenTable['task'], string>,
);

/** The object type and action of the memory of a traffic suggestion (apps/api agents/traffic-deps.ts TRAFFIC_DEP_OBJECT / _ACTION). */
export const TRAFFIC_DEP_OBJECT = 'service_dep';
export const TRAFFIC_DEP_ACTION = 'agents.trafficDep';

/**
 * dozor_system: audit entries of company $1 older than $2, at most $3, oldest first along audit_log_at_idx (org_id, at DESC, id DESC,
 * read backwards). Kept whatever their age: the newest entry per object_id of object type service_dep and action agents.trafficDep
 * (T-401: the memory that a traffic suggestion a person removed is never made again; an older entry of the same pair goes). Strict `<`.
 * Without SKIP LOCKED (no UPDATE right, as above); audit rows are only ever inserted, so nobody holds one. The DELETE re-checks the age;
 * the keep rule only becomes weaker over time (a newer entry can only be added). Trigger audit_log_delete_expired_only refuses this role an
 * entry younger than 365 days and the newest of a pair. Every statement names the company: dozor_system bypasses row level security.
 */
export const PRUNE_AUDIT_LOG_SQL = `WITH target AS (
    SELECT a.org_id, a.id FROM audit_log a
     WHERE a.org_id = $1 AND a.at < $2
       AND NOT (a.object_type = '${TRAFFIC_DEP_OBJECT}' AND a.action = '${TRAFFIC_DEP_ACTION}'
                AND NOT EXISTS (SELECT 1 FROM audit_log n
                                 WHERE n.org_id = a.org_id AND n.object_type = a.object_type AND n.object_id = a.object_id
                                   AND n.action = a.action AND (n.at, n.id) > (a.at, a.id)))
     ORDER BY a.at, a.id
     LIMIT $3
  )
  DELETE FROM audit_log d USING target t WHERE d.org_id = $1 AND d.org_id = t.org_id AND d.id = t.id AND d.at < $2
  RETURNING 1 AS deleted`;

/**
 * dozor_system: finished outbox rows (sent, failed, expired) of every company created before $1, at most $2, oldest first along
 * outbox_finished_idx, locked FOR UPDATE SKIP LOCKED (dozor_system may UPDATE the delivery columns, so it can take a row lock: a row the
 * notifier or the relay holds is skipped). Kept whatever their age, because a running delivery still reads them:
 *  - a parent with a pending delivery (the push sender reads the parent of the delivery it sends, notifier/push/sender.ts);
 *  - a child whose parent is still pending (the fan-out reads the keys of the children of the parent before it writes more,
 *    notifier/core/fanout.ts childKeys, notifier/status/children.ts).
 * The parent is named in the payload as text; anything but a bigint is no parent (never a failing cast). Trigger
 * outbox_delete_realtime_only refuses this role a pending row and one younger than a day. Strict `<`.
 */
export const PRUNE_OUTBOX_SQL = `WITH target AS (
    SELECT o.org_id, o.id FROM outbox o
     WHERE o.status <> 'pending' AND o.created_at < $1
       AND NOT EXISTS (SELECT 1 FROM outbox c
                        WHERE c.org_id = o.org_id AND c.payload->>'source' = 'delivery' AND c.payload->>'parent' = o.id::text
                          AND c.status = 'pending')
       AND NOT EXISTS (SELECT 1 FROM outbox p
                        WHERE p.org_id = o.org_id AND p.status = 'pending'
                          AND p.id = CASE WHEN o.payload->>'parent' ~ '^[0-9]{1,18}$' THEN (o.payload->>'parent')::bigint END)
     ORDER BY o.created_at, o.org_id, o.id
     LIMIT $2
     FOR UPDATE OF o SKIP LOCKED
  )
  DELETE FROM outbox d USING target t
   WHERE d.org_id = t.org_id AND d.id = t.id AND d.status <> 'pending' AND d.created_at < $1
  RETURNING 1 AS deleted`;
