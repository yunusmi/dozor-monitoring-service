// The work of the janitor in the scope of ONE company (dozor_app, RLS): each function is one bounded step in the caller's transaction.
// The caller (janitor.ts) computes every cutoff from the clock of the database and repeats a step while it comes back full.
import type { Row } from '@dozor/database/client';
import { type AckOnResolve, decideOrphanClosures, type OrphanCandidate } from '@dozor/core/incidents';
import { changeStatement, eventsStatement, ms, toIncident } from '../../incidents/rows.ts';
import {
  LOCK_ARCHIVED_ENV_SQL,
  ORPHANS_SQL,
  PRUNE_ACK_TOKENS_SQL,
  PRUNE_HEARTBEAT_RUNS_SQL,
  PRUNE_INVITES_SQL,
  PRUNE_ROUNDS_SQL,
  PURGE_SECRET_VALUES_SQL,
} from './statements.ts';
import { DAY_MS } from './params.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** Rows of one statement; bounds the locks a step holds and the time it takes. */
export const MAX_ROWS_PER_STATEMENT = 5000;

function checkLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ROWS_PER_STATEMENT) throw new RangeError('janitor row limit out of range');
  return limit;
}

function checkCutoff(cutoff: Date): Date {
  if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) throw new RangeError('janitor cutoff is not a time');
  return cutoff;
}

async function deleted(query: Query, sql: string, values: readonly unknown[]): Promise<number> {
  return (await query(sql, values)).length;
}

/** Decided rounds older than `cutoff`, beyond the newest `keep` of their check and environment. */
export async function pruneRounds(query: Query, orgId: string, cutoff: Date, keep: number, limit: number): Promise<number> {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new RangeError('janitor keep out of range');
  return await deleted(query, PRUNE_ROUNDS_SQL, [orgId, checkCutoff(cutoff), keep, checkLimit(limit)]);
}

/** Heartbeat signals older than `cutoff` that the heartbeat sweep no longer reads. */
export async function pruneHeartbeatRuns(query: Query, orgId: string, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_HEARTBEAT_RUNS_SQL, [orgId, checkCutoff(cutoff), checkLimit(limit)]);
}

/** Ack tokens that expired or were used before `cutoff`. */
export async function pruneAckTokens(query: Query, orgId: string, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_ACK_TOKENS_SQL, [orgId, checkCutoff(cutoff), checkLimit(limit)]);
}

/** Invites that expired or were accepted before `cutoff`. */
export async function pruneInvites(query: Query, orgId: string, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_INVITES_SQL, [orgId, checkCutoff(cutoff), checkLimit(limit)]);
}

/**
 * One step of the purge of an environment archived before `cutoff`: null when it is not (any more) archived that long, or a restore
 * holds its row; otherwise the per-environment secret values deleted by this step. A second purge shares the row lock and skips the
 * values the first one holds.
 */
export async function purgeArchivedEnv(query: Query, orgId: string, envId: string, cutoff: Date, limit: number): Promise<number | null> {
  const values = [orgId, envId, checkLimit(limit)];
  const locked = await query(LOCK_ARCHIVED_ENV_SQL, [orgId, envId, checkCutoff(cutoff)]);
  if (locked.length === 0) return null;
  return await deleted(query, PURGE_SECRET_VALUES_SQL, values);
}

export interface OrphanStep {
  /** Incidents closed (resolved, reason `orphaned`, no recovery message). */
  readonly closed: number;
  /** Incidents core refused to read (a broken column): they stay open and are logged by the caller. */
  readonly corruptIds: readonly string[];
  /** Candidates read (a full page means: run the step again). */
  readonly read: number;
}

export interface OrphanInput {
  /** The time of the closing, from the clock of the database in this transaction. */
  readonly at: number;
  readonly orphanDays: number;
  readonly ackOnResolve: AckOnResolve;
  readonly limit: number;
  readonly newId: () => string;
}

/**
 * Closes the open incidents of company `orgId` whose check went away at least `orphanDays` ago (statements.ts ORPHANS_SQL: the last sign
 * of the check), through core decideOrphanClosures: status resolved, a `resolved` event with reason `orphaned`, every timer cancelled,
 * and no outbox row. Each change is the one conditional UPDATE of the engine (incidents/rows.ts); the rows are locked by the read, so a
 * change that matches nothing is a defect and rolls the step back.
 */
export async function closeOrphans(query: Query, orgId: string, input: OrphanInput): Promise<OrphanStep> {
  const { at, orphanDays } = input;
  if (!Number.isFinite(at)) throw new RangeError('janitor clock is not a time');
  if (!Number.isSafeInteger(orphanDays) || orphanDays < 1) throw new RangeError('janitor orphanDays out of range');
  const rows = await query(ORPHANS_SQL, [orgId, new Date(at - orphanDays * DAY_MS), checkLimit(input.limit)]);
  const candidates: OrphanCandidate[] = rows.map((row) => ({
    incident: toIncident(row),
    orphanedSince: ms(row['orphaned_since']),
    lastRoundAt: ms(row['last_round_at']),
  }));
  const decision = decideOrphanClosures({ at, orphanDays, candidates, ackOnResolve: input.ackOnResolve });
  if (decision.status === 'invalid') throw new RangeError(`orphan closing refused by core: ${decision.field}`);
  const closed = [...decision.closed].sort((a, b) => (a.incidentId < b.incidentId ? -1 : a.incidentId > b.incidentId ? 1 : 0));
  for (const change of closed) {
    const update = changeStatement(orgId, change);
    if ((await query(update.sql, update.values)).length === 0) throw new Error('an orphaned incident changed under its lock');
    const events = eventsStatement(orgId, change.incidentId, change.events, input.newId);
    if (events !== null) await query(events.sql, events.values);
  }
  return { closed: closed.length, corruptIds: decision.corruptIncidentIds, read: rows.length };
}
