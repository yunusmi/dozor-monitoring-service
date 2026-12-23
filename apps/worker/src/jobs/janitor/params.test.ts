import { describe, expect, it } from 'vitest';
import {
  ANSWERED_JANITOR_PARAMS,
  ARCHIVED_ENV_PURGE_AFTER_MS,
  AUDIT_LOG_RETENTION_MS,
  checkJanitorParams,
  DAY_MS,
  ENDED_TOKENS_RETENTION_MS,
  IDEMPOTENCY_KEYS_GRACE_MS,
  type JanitorParams,
  KEEP_NEWEST_ROUNDS,
  ORPHAN_CLOSE_DAYS,
  RAW_RESULTS_RETENTION_MS,
} from './params.ts';

const valid: JanitorParams = { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 30 * DAY_MS };

describe('janitor parameters', () => {
  it('holds the answered values with their sources (BUSINESS_LOGIC 4, Q-62, Q-65) and no heartbeat window', () => {
    expect(ORPHAN_CLOSE_DAYS).toBe(7);
    expect(RAW_RESULTS_RETENTION_MS).toBe(30 * 86_400_000);
    expect(ENDED_TOKENS_RETENTION_MS).toBe(90 * 86_400_000);
    expect(ARCHIVED_ENV_PURGE_AFTER_MS).toBe(31 * 86_400_000);
    // 3 x max(flap_n, flap_m), flap_m <= 20: what the engine may read back
    expect(KEEP_NEWEST_ROUNDS).toBe(60);
    // technical (T-358): an hour past the 24 h of a key
    expect(IDEMPOTENCY_KEYS_GRACE_MS).toBe(3_600_000);
    expect('heartbeatRunsRetentionMs' in ANSWERED_JANITOR_PARAMS).toBe(false);
    // Q-62 item 3 (T-329): the audit log a year; the outbox window is open, so no value of it is answered
    expect(AUDIT_LOG_RETENTION_MS).toBe(365 * 86_400_000);
    expect(ANSWERED_JANITOR_PARAMS.auditLogRetentionMs).toBe(AUDIT_LOG_RETENTION_MS);
    expect('outboxRetentionMs' in ANSWERED_JANITOR_PARAMS).toBe(false);
    expect(checkJanitorParams(valid)).toEqual(valid);
  });

  it('the open outbox window (T-329): absent or null turns the outbox pruning off, a window is taken as given', () => {
    expect(checkJanitorParams(valid).outboxRetentionMs).toBeUndefined();
    expect(checkJanitorParams({ ...valid, outboxRetentionMs: null }).outboxRetentionMs).toBeNull();
    expect(checkJanitorParams({ ...valid, outboxRetentionMs: DAY_MS }).outboxRetentionMs).toBe(DAY_MS);
    expect(checkJanitorParams({ ...valid, outboxRetentionMs: 3650 * DAY_MS }).outboxRetentionMs).toBe(3650 * DAY_MS);
  });

  it('keeps at least the window the engine may read: 3 x the largest flap_m', () => {
    // No constant is exported for it: flap_m <= 20 is the CHECK checks_flap_check (migration 0001-03-services), and the engine reads
    // back min(historyLimit, 3 x max(flap_n, flap_m)) rounds (incidents/engine.ts historyLimitOf). Raising either limit must raise this.
    const MAX_FLAP_M = 20;
    expect(KEEP_NEWEST_ROUNDS).toBeGreaterThanOrEqual(3 * MAX_FLAP_M);
    expect(() => checkJanitorParams({ ...valid, keepNewestRounds: 3 * MAX_FLAP_M - 1 })).toThrow(/keepNewestRounds/);
  });

  it('refuses a missing open window instead of falling back to a value', () => {
    const missing = { ...ANSWERED_JANITOR_PARAMS } as unknown as JanitorParams;
    expect(() => checkJanitorParams(missing)).toThrow(/heartbeatRunsRetentionMs/);
  });

  const wrong: readonly [keyof JanitorParams, unknown][] = [
    ['orphanCloseDays', 0],
    ['orphanCloseDays', 6.5],
    ['orphanCloseDays', Number.NaN],
    ['orphanCloseDays', '7'],
    ['ackOnResolve', 'close'],
    ['roundsRetentionMs', DAY_MS - 1],
    ['roundsRetentionMs', Number.POSITIVE_INFINITY],
    ['roundsRetentionMs', 30 * DAY_MS + 0.5],
    ['keepNewestRounds', KEEP_NEWEST_ROUNDS - 1],
    ['heartbeatRunsRetentionMs', 60_000],
    ['heartbeatRunsRetentionMs', -30 * DAY_MS],
    ['heartbeatRunsRetentionMs', null],
    ['endedTokensRetentionMs', 0],
    ['endedTokensRetentionMs', 3651 * DAY_MS],
    // never inside the restore window of an archived environment
    ['archivedEnvPurgeAfterMs', ARCHIVED_ENV_PURGE_AFTER_MS - 1],
    // a key is never deleted at (or before) its expiry by the clock of the database, nor kept for days
    ['idempotencyKeysGraceMs', 0],
    ['idempotencyKeysGraceMs', 59_999],
    ['idempotencyKeysGraceMs', -3_600_000],
    ['idempotencyKeysGraceMs', DAY_MS + 1],
    ['idempotencyKeysGraceMs', Number.NaN],
    ['idempotencyKeysGraceMs', undefined],
    // the database refuses an audit entry younger than a year (0004-19): a shorter window would only fail
    ['auditLogRetentionMs', AUDIT_LOG_RETENTION_MS - 1],
    ['auditLogRetentionMs', Number.NaN],
    ['auditLogRetentionMs', undefined],
    // a NaN or a unit mistake must not silently delete everything or nothing
    ['outboxRetentionMs', Number.NaN],
    ['outboxRetentionMs', 0],
    ['outboxRetentionMs', DAY_MS - 1],
    ['outboxRetentionMs', 3651 * DAY_MS],
    ['outboxRetentionMs', '30'],
  ];
  it.each(wrong)('refuses %s = %s', (field, value) => {
    expect(() => checkJanitorParams({ ...valid, [field]: value })).toThrow(new RegExp(field));
  });

  it('accepts the bounds themselves', () => {
    expect(() =>
      checkJanitorParams({
        ...valid,
        orphanCloseDays: 1,
        roundsRetentionMs: DAY_MS,
        keepNewestRounds: KEEP_NEWEST_ROUNDS,
        heartbeatRunsRetentionMs: DAY_MS,
        archivedEnvPurgeAfterMs: ARCHIVED_ENV_PURGE_AFTER_MS,
        idempotencyKeysGraceMs: 60_000,
      }),
    ).not.toThrow();
    expect(() => checkJanitorParams({ ...valid, idempotencyKeysGraceMs: DAY_MS })).not.toThrow();
  });
});
