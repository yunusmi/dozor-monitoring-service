// The statements of the janitor (T-058), each ONE statement so that the rule and the delete see the same snapshot. Every delete:
//  - is bounded: at most $limit rows, chosen in a CTE and locked FOR UPDATE SKIP LOCKED (backend rules: a row you delete takes FOR
//    UPDATE). A row another transaction holds (a request, a second worker) is skipped and found again by a later pass, so two workers
//    split the work instead of waiting for each other or deleting twice (heartbeat_runs and the idempotency keys: see their
//    statements);
//  - states its age rule against a cutoff passed in, computed from the clock of the database by the caller. The retention deletes
//    (rounds, heartbeat runs, ack tokens, invites, idempotency keys) use a strict `<`: a row exactly at the cutoff stays. Two rules are
//    inclusive on purpose: ORPHANS_SQL (`<=`, exactly what core decideOrphanClosures closes: at - since >= orphanDays) and the archived
//    environments (`<=`, "31 days or more", params.ts ARCHIVED_ENV_PURGE_AFTER_MS);
//  - is idempotent: the DELETE checks the rule again on its own snapshot, and a second run finds nothing more to do. For rounds and
//    heartbeat runs the DELETE re-checks only the age and the verdict, not the keep rules (60 newer decided rounds; a newer signal of
//    the same event, not the first start of the run in progress). That is safe because these conditions only become more true over time: what makes
//    a row deletable is newer rows of its check, which keep being added, and the newest ones are never deletable themselves.
// Nothing here reads or writes audit_log rows except the read of their times in ORPHANS_SQL.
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
 * Whether environment $2 of company $1 still has a per-environment secret value (T-330 review). A plain read WITHOUT a lock, in the
 * transaction of the short purge step after its delete: it sees the values that step deleted as gone and every committed value a
 * concurrent transaction holds as still there (a row lock does not hide a row from a plain read). The janitor remembers an environment
 * as purged only when this finds nothing; secret_values is the only table the purge deletes from.
 */
export const ARCHIVED_ENV_VALUES_LEFT_SQL = 'SELECT 1 AS found FROM secret_values WHERE org_id = $1 AND env_id = $2 LIMIT 1';
