// Parameters of the janitor (T-058). The answered values are constants with their source; the open ones have NO value here: whoever
// wires the janitor passes them, and a missing or malformed value refuses to start (fail closed: a NaN window would delete everything or
// nothing, silently). Changing an answered value is a product decision, not a refactor.
import { isAckOnResolve, type AckOnResolve } from '@dozor/core/incidents';

export const DAY_MS = 86_400_000;

/** BUSINESS_LOGIC 4 "Закрытие": orphaned incidents (check deleted or switched off) are closed by the janitor after 7 days. */
export const ORPHAN_CLOSE_DAYS = 7;
/** Q-62 (owner, 2026-12-03): raw results are kept 30 days; decided check_rounds older than that go too (T-050 review I5). */
export const RAW_RESULTS_RETENTION_MS = 30 * DAY_MS;
/**
 * Q-62 (decided on the owner's request, 2026-12-03): ended sessions and used or expired tokens are kept 90 days. The same window for ack
 * tokens and invites (company) and, since T-329, for sessions, refresh tokens, password reset tokens, pairing codes and e-mail codes
 * (accounts), counted from the moment the row ended (expired, revoked, used or consumed, whichever came first).
 */
export const ENDED_TOKENS_RETENTION_MS = 90 * DAY_MS;
/**
 * Q-62 item 3 (decided on the owner's request, 2026-12-03): the audit log is kept 365 days (T-329). Never shorter: trigger
 * audit_log_delete_expired_only (migration 0004-19) refuses the janitor any entry younger than that.
 */
export const AUDIT_LOG_RETENTION_MS = 365 * DAY_MS;
/**
 * Q-65: "more than 30 days" after the archive (the restore window, apps/api services/archive.ts) the janitor deletes what belonged to it.
 * 31 days, not 30: the API restore judges isRestorable(archivedAt, now) with the clock of the app taken BEFORE it waits for the lock of
 * the environment, while the purge judges by the clock of the database under FOR SHARE. A restore that starts just inside 30 days and
 * waits for a purge would otherwise succeed after the purge emptied the environment. The extra day keeps every purge well past any restore
 * that can still be accepted (clock skew and lock waits are seconds, not a day).
 */
export const ARCHIVED_ENV_PURGE_AFTER_MS = 31 * DAY_MS;
/**
 * Technical: decided rounds per check and environment that are never pruned, whatever their age. The engine reads at most
 * 3 x max(flap_n, flap_m) rounds back from the first undecided one (incidents/engine.ts historyLimitOf), and flap_m <= 20 (checks_flap_check).
 */
export const KEEP_NEWEST_ROUNDS = 60;
/**
 * Technical (T-358): idempotency keys are deleted this long after their expires_at. The API writes expires_at = its clock + 24 h
 * (IDEMPOTENCY_TTL_MS, apps/api/src/app/idempotency.ts) and replays a key while expires_at > its clock; the janitor judges by the clock
 * of the database. The margin covers a database clock ahead of an API clock (seconds) and a request that started just before expiry
 * and is still running; a key stays at most this much longer than its 24 h.
 */
export const IDEMPOTENCY_KEYS_GRACE_MS = 60 * 60_000;
/** What the incident engine stores for a closing without an acknowledgement (incidents/params.ts INTERIM_ENGINE_PARAMS, Q-55). */
export const ORPHAN_ACK_ON_RESOLVE: AckOnResolve = 'leave_null';

export interface JanitorParams {
  /** Days after the last sign of the check (see orphans.ts) an open incident of a deleted or switched-off check is closed. */
  readonly orphanCloseDays: number;
  readonly ackOnResolve: AckOnResolve;
  /** Decided rounds older than this are deleted (beyond the newest `keepNewestRounds` of their check and environment). */
  readonly roundsRetentionMs: number;
  readonly keepNewestRounds: number;
  /**
   * OPEN (found during T-074): neither the spec nor a question names a window for heartbeat signals. No value here on purpose. The newest
   * signal of each kind per check and the starts of the run in progress are kept whatever the window (heartbeat/sweep.ts reads them).
   */
  readonly heartbeatRunsRetentionMs: number;
  /** Used or expired ack tokens and expired or accepted invites are deleted this long after they ended. */
  readonly endedTokensRetentionMs: number;
  /** Archived longer than this: the per-environment rows the janitor may delete go (never shorter than the restore window). */
  readonly archivedEnvPurgeAfterMs: number;
  /** Idempotency keys (both tables) are deleted this long after their expires_at (at least a minute, at most a day). */
  readonly idempotencyKeysGraceMs: number;
  /** Audit entries older than this are deleted (T-329), except the newest agents.trafficDep entry per pair. At least 365 days. */
  readonly auditLogRetentionMs: number;
  /**
   * OPEN (T-329): neither the spec nor a question names how long finished outbox rows (sent, failed, expired) are kept. No value here on
   * purpose: absent or null, the janitor deletes NO outbox row (and says so once at construction); whoever wires it passes the window.
   * At least one day (trigger outbox_delete_realtime_only refuses a younger row; the delivery counters of the channels read 24 h).
   */
  readonly outboxRetentionMs?: number | null;
}

/** Every answered value; the wiring adds the open ones (`heartbeatRunsRetentionMs`, `outboxRetentionMs`). */
export const ANSWERED_JANITOR_PARAMS: Omit<JanitorParams, 'heartbeatRunsRetentionMs' | 'outboxRetentionMs'> = Object.freeze({
  orphanCloseDays: ORPHAN_CLOSE_DAYS,
  ackOnResolve: ORPHAN_ACK_ON_RESOLVE,
  roundsRetentionMs: RAW_RESULTS_RETENTION_MS,
  keepNewestRounds: KEEP_NEWEST_ROUNDS,
  endedTokensRetentionMs: ENDED_TOKENS_RETENTION_MS,
  archivedEnvPurgeAfterMs: ARCHIVED_ENV_PURGE_AFTER_MS,
  idempotencyKeysGraceMs: IDEMPOTENCY_KEYS_GRACE_MS,
  auditLogRetentionMs: AUDIT_LOG_RETENTION_MS,
});

/** At most 10 years: a window longer than that is a unit mistake (seconds for milliseconds), never a choice. */
const MAX_WINDOW_MS = 3650 * DAY_MS;

const wholeIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * The parameters as given, or a RangeError naming the first wrong one. Windows are whole milliseconds of at least one day (a minute
 * typed for a day must not empty a table); the archive purge is never shorter than the restore window.
 */
export function checkJanitorParams(params: JanitorParams): JanitorParams {
  const fields: readonly [keyof JanitorParams, boolean][] = [
    ['orphanCloseDays', wholeIn(params.orphanCloseDays, 1, 3650)],
    ['ackOnResolve', isAckOnResolve(params.ackOnResolve)],
    ['roundsRetentionMs', wholeIn(params.roundsRetentionMs, DAY_MS, MAX_WINDOW_MS)],
    ['keepNewestRounds', wholeIn(params.keepNewestRounds, KEEP_NEWEST_ROUNDS, 100_000)],
    ['heartbeatRunsRetentionMs', wholeIn(params.heartbeatRunsRetentionMs, DAY_MS, MAX_WINDOW_MS)],
    ['endedTokensRetentionMs', wholeIn(params.endedTokensRetentionMs, DAY_MS, MAX_WINDOW_MS)],
    ['archivedEnvPurgeAfterMs', wholeIn(params.archivedEnvPurgeAfterMs, ARCHIVED_ENV_PURGE_AFTER_MS, MAX_WINDOW_MS)],
    ['idempotencyKeysGraceMs', wholeIn(params.idempotencyKeysGraceMs, 60_000, DAY_MS)],
    ['auditLogRetentionMs', wholeIn(params.auditLogRetentionMs, AUDIT_LOG_RETENTION_MS, MAX_WINDOW_MS)],
    // Absent or null: no outbox pruning. Any other value (NaN, a string, 0) must be a window, or the janitor does not start.
    ['outboxRetentionMs', params.outboxRetentionMs === undefined || params.outboxRetentionMs === null || wholeIn(params.outboxRetentionMs, DAY_MS, MAX_WINDOW_MS)],
  ];
  const wrong = fields.find(([, ok]) => !ok);
  if (wrong !== undefined) throw new RangeError(`janitor parameter ${wrong[0]} is missing or out of range`);
  return Object.freeze({ ...params });
}
