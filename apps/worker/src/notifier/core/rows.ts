// Outbox rows as the notifier reads them (dozor_system), and the statements that move their delivery state. Every write is
// conditional on the claim or take it belongs to, so a second process that holds an older copy changes nothing.
import type { OutboxMessage } from '@dozor/core/notify';
import type { Row } from '@dozor/database/client';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** What the notifier needs of a SystemDatabase (dozor_system): one scope with a query. */
export interface SystemRunner {
  system<T>(fn: (scope: { readonly query: Query }) => Promise<T>, options?: { readonly timeoutMs?: number }): Promise<T>;
}

/** What the notifier needs of an AppDatabase (dozor_app): one scope of a company with a query. */
export interface TenantRunner {
  tenant<T>(orgId: string, options: { readonly timeoutMs?: number }, fn: (scope: { readonly query: Query }) => Promise<T>): Promise<T>;
}

/**
 * The scope of a company with a savepoint (`Scope.savepoint` of @dozor/database): a part that may fail without losing the transaction.
 * The fan-out writes the record of who was paged in one (T-380), so a failure there never holds back the deliveries.
 */
export interface SavepointScope {
  readonly query: Query;
  readonly savepoint: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** A TenantRunner whose scope also has a savepoint (an AppDatabase is one). */
export interface SavepointTenantRunner {
  tenant<T>(orgId: string, options: { readonly timeoutMs?: number }, fn: (scope: SavepointScope) => Promise<T>): Promise<T>;
}

export interface OutboxRow {
  readonly orgId: string;
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly createdAtMs: number;
  readonly dueAtMs: number | null;
  readonly nextRetryAtMs: number | null;
  readonly lastAttemptAtMs: number | null;
  readonly retryDelayMs: number | null;
}

export const ROW_COLUMNS = 'org_id, id, kind, status, attempts, max_attempts, created_at, due_at, next_retry_at, last_attempt_at, retry_delay_ms';

/** A time column: its milliseconds, null for NULL, NaN for anything else (core reports it, nothing throws here). */
function time(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.getTime() : Number.NaN;
}

/** An integer column (bigint comes as a string). NaN when it is not one. */
function integer(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?\d{1,16}$/.test(value)) return Number(value);
  return Number.NaN;
}

export function readOutboxRow(row: Row): OutboxRow {
  const retryDelay = row['retry_delay_ms'];
  return {
    orgId: String(row['org_id']),
    id: String(row['id']),
    kind: String(row['kind']),
    status: String(row['status']),
    attempts: integer(row['attempts']),
    maxAttempts: integer(row['max_attempts']),
    createdAtMs: time(row['created_at']) ?? Number.NaN,
    dueAtMs: time(row['due_at']),
    nextRetryAtMs: time(row['next_retry_at']),
    lastAttemptAtMs: time(row['last_attempt_at']),
    retryDelayMs: retryDelay === null || retryDelay === undefined ? null : integer(retryDelay),
  };
}

const STATUSES: readonly OutboxMessage['status'][] = ['pending', 'sent', 'failed', 'expired'];

/** The row as core/notify sees it; null for a status that is not one of the four (the CHECK of the column rules it out). */
export function coreMessage(row: OutboxRow): OutboxMessage | null {
  const status = STATUSES.find((known) => known === row.status);
  if (status === undefined) return null;
  return {
    status,
    attempts: row.attempts,
    createdAtMs: row.createdAtMs,
    dueAtMs: row.dueAtMs,
    nextRetryAtMs: row.nextRetryAtMs,
    lastAttemptAtMs: row.lastAttemptAtMs,
    retryDelayMs: row.retryDelayMs,
  };
}

/** The time of the database: every decision of the notifier is made by this clock, never by the clock of the process. */
export async function databaseNow(query: Query): Promise<number> {
  const rows = await query('SELECT now() AS now');
  const value = rows[0]?.['now'];
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error('the database gave no time');
  return value.getTime();
}

/**
 * Exactly the poll predicate of T-014: pending AND (next_retry_at IS NULL OR next_retry_at <= now OR created_at > now + skew OR
 * last_attempt_at > now + skew). The last two find rows written by a clock that was ahead (a clock step back): decideSend restarts
 * their wait once and the relay stores its end. $1 = now of the database, $2 = now + skew, $3 = batch.
 * Rows of kind `realtime` (T-287) are never this relay's: the realtime relay claims them on its own (notifier/realtime/relay.ts), so a
 * burst of panel events can never fill the batch of pages, and a page is never published as a realtime event.
 */
export const POLL_SQL = `SELECT ${ROW_COLUMNS} FROM outbox
  WHERE status = 'pending' AND kind <> 'realtime'
    AND (next_retry_at IS NULL OR next_retry_at <= $1 OR created_at > $2 OR last_attempt_at > $2)
  ORDER BY coalesce(next_retry_at, due_at, created_at), id
  LIMIT $3
  FOR NO KEY UPDATE SKIP LOCKED`;

const date = (ms: number): Date => new Date(ms);

export async function setStatus(query: Query, row: Pick<OutboxRow, 'orgId' | 'id'>, status: 'expired' | 'failed'): Promise<void> {
  await query(`UPDATE outbox SET status = $3 WHERE org_id = $1 AND id = $2 AND status = 'pending'`, [row.orgId, row.id, status]);
}

export async function storeNextRetry(query: Query, row: Pick<OutboxRow, 'orgId' | 'id'>, nextRetryAtMs: number): Promise<void> {
  await query(`UPDATE outbox SET next_retry_at = $3 WHERE org_id = $1 AND id = $2 AND status = 'pending'`, [
    row.orgId,
    row.id,
    date(nextRetryAtMs),
  ]);
}

/**
 * A wait of `leaseMs` that starts now (by the clock of the database): last_attempt_at = now, next_retry_at = now + lease,
 * retry_delay_ms = lease. The attempts are not counted: a claim or a take is not an attempt (a lost message must not use one up).
 * core reads the row as an ordinary wait, so a row whose holder died is decided again when the wait ends.
 */
export async function lease(
  query: Query,
  row: Pick<OutboxRow, 'orgId' | 'id'>,
  nowMs: number,
  leaseMs: number,
  expect?: { readonly lastAttemptAtMs: number; readonly nextRetryAtMs: number },
): Promise<Row[]> {
  const values: unknown[] = [row.orgId, row.id, date(nowMs), date(nowMs + leaseMs), leaseMs];
  let condition = '';
  if (expect !== undefined) {
    values.push(date(expect.lastAttemptAtMs), date(expect.nextRetryAtMs));
    condition = ' AND last_attempt_at = $6 AND next_retry_at = $7';
  }
  return query(
    `UPDATE outbox SET last_attempt_at = $3, next_retry_at = $4, retry_delay_ms = $5
      WHERE org_id = $1 AND id = $2 AND status = 'pending'${condition}
      RETURNING kind, payload, attempts, max_attempts, created_at, due_at`,
    values,
  );
}

export interface StateWrite {
  readonly status: 'pending' | 'sent' | 'failed' | 'expired';
  readonly attempts: number;
  readonly nextRetryAtMs: number | null;
  readonly lastAttemptAtMs: number | null;
  readonly retryDelayMs: number | null;
}

/** Writes the state after an attempt, only while the row is still under the take `held`. False: somebody else moved it. */
export async function writeState(
  query: Query,
  row: Pick<OutboxRow, 'orgId' | 'id'>,
  state: StateWrite,
  held: { readonly lastAttemptAtMs: number; readonly nextRetryAtMs: number },
): Promise<boolean> {
  const at = (ms: number | null): Date | null => (ms === null ? null : date(ms));
  const rows = await query(
    `UPDATE outbox SET status = $3, attempts = $4, next_retry_at = $5, last_attempt_at = $6, retry_delay_ms = $7
      WHERE org_id = $1 AND id = $2 AND status = 'pending' AND last_attempt_at = $8 AND next_retry_at = $9
      RETURNING 1 AS written`,
    [
      row.orgId,
      row.id,
      state.status,
      state.attempts,
      at(state.nextRetryAtMs),
      at(state.lastAttemptAtMs),
      state.retryDelayMs,
      date(held.lastAttemptAtMs),
      date(held.nextRetryAtMs),
    ],
  );
  return rows.length === 1;
}
