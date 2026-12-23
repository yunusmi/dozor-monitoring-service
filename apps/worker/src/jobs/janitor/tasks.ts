// The work of the janitor in the scope of ONE company (dozor_app, RLS): each function is one bounded step in the caller's transaction.
// Except the idempotency keys (T-358), the ended account tokens and the finished outbox rows (T-329): dozor_system, across companies and
// accounts; and the audit log (T-329): dozor_system, one company at a time, every statement naming it.
// The caller (janitor.ts) computes every cutoff from the clock of the database and repeats a step while it comes back full.
// Audit rows (T-329, Q-62 item 5; actor and source `system`): one per incident the janitor closes, and one per purge step of an archived
// environment that deleted something, each in the transaction of the change. The retention deletes of technical rows (rounds, heartbeat
// signals, ended tokens and invites, idempotency keys, outbox rows, audit entries) write none: they would be most of the audit log.
import type { Row } from '@dozor/database/client';
import { type AckOnResolve, type Closure, decideOrphanClosures, type OrphanCandidate } from '@dozor/core/incidents';
import { changeStatementWithEvent } from '../../incidents/realtime.ts';
import { eventsStatement, ms, toIncident } from '../../incidents/rows.ts';
import type { Logger } from '../../logger.ts';
import { type AlertRules, INTERIM_ALERT_RULES, type ParsedPart, parseRulesPart, resolveRules, type RulesProblem } from '../../incidents/alert-rules.ts';
import {
  type AccountTokenTable,
  ARCHIVED_ENV_VALUES_LEFT_SQL,
  AUDIT_ARCHIVED_ENV_PURGED,
  AUDIT_CLOSINGS_SQL,
  AUDIT_INCIDENT_CLOSED,
  AUDIT_PURGE_SQL,
  AUDIT_SOURCE,
  LIFECYCLE_RULES_SQL,
  LOCK_ARCHIVED_ENV_SQL,
  LOCK_COMPANY_SQL,
  ORPHANS_SQL,
  OVER_AGE_SQL,
  PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL,
  PRUNE_ACCOUNT_TOKENS_SQL,
  PRUNE_ACK_TOKENS_SQL,
  PRUNE_AUDIT_LOG_SQL,
  PRUNE_HEARTBEAT_RUNS_SQL,
  PRUNE_IDEMPOTENCY_KEYS_SQL,
  PRUNE_INVITES_SQL,
  PRUNE_OUTBOX_SQL,
  PRUNE_ROUNDS_SQL,
  PURGE_DEPLOYS_SQL,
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The cursor of a walk over incidents: null, or an id (anything else would turn the filter off or fail in the statement). */
function checkAfter(after: string | null | undefined): string | null {
  if (after === null || after === undefined) return null;
  if (!UUID.test(after)) throw new RangeError('janitor incident cursor is not an id');
  return after;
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

/** dozor_system (T-358): idempotency keys of every company that expired before `cutoff`. */
export async function pruneIdempotencyKeys(query: Query, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_IDEMPOTENCY_KEYS_SQL, [checkCutoff(cutoff), checkLimit(limit)]);
}

/** dozor_system (T-358): idempotency keys of every account that expired before `cutoff`. */
export async function pruneAccountIdempotencyKeys(query: Query, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_ACCOUNT_IDEMPOTENCY_KEYS_SQL, [checkCutoff(cutoff), checkLimit(limit)]);
}

/** dozor_system (T-329): rows of the account token table `table` of every account that ended before `cutoff`. */
export async function pruneAccountTokens(query: Query, table: AccountTokenTable, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_ACCOUNT_TOKENS_SQL[table.task], [checkCutoff(cutoff), checkLimit(limit)]);
}

/**
 * dozor_system (T-329): audit entries of company `orgId` older than `cutoff`, the newest memory of each traffic pair kept. dozor_system
 * bypasses row level security, so the company is checked here before any statement: an id, never null or anything else.
 */
export async function pruneAuditLog(query: Query, orgId: string, cutoff: Date, limit: number): Promise<number> {
  if (typeof orgId !== 'string' || !UUID.test(orgId)) throw new RangeError('janitor company is not an id');
  return await deleted(query, PRUNE_AUDIT_LOG_SQL, [orgId, checkCutoff(cutoff), checkLimit(limit)]);
}

/** dozor_system (T-329): finished outbox rows of every company created before `cutoff` that no running delivery reads. */
export async function pruneOutbox(query: Query, cutoff: Date, limit: number): Promise<number> {
  return await deleted(query, PRUNE_OUTBOX_SQL, [checkCutoff(cutoff), checkLimit(limit)]);
}

/** What one purge step of an archived environment deleted. */
export interface PurgeCounts {
  readonly secretValues: number;
  readonly deploys: number;
}

/**
 * One step of the purge of an environment archived before `cutoff`: null when it is not (any more) archived that long, or a restore
 * holds its row; otherwise what this step deleted: at most `limit` per-environment secret values and `limit` deploys (T-329). A second
 * purge shares the row lock, skips the values the first one holds and waits for the deploys it deletes. A step that deleted something
 * writes its audit row (actor and source `system`, id from `newId`) in the same transaction, after FOR KEY SHARE on the company row.
 */
export async function purgeArchivedEnv(
  query: Query,
  orgId: string,
  envId: string,
  cutoff: Date,
  limit: number,
  newId: () => string,
): Promise<PurgeCounts | null> {
  const values = [orgId, envId, checkLimit(limit)];
  const locked = await query(LOCK_ARCHIVED_ENV_SQL, [orgId, envId, checkCutoff(cutoff)]);
  if (locked.length === 0) return null;
  const secretValues = await deleted(query, PURGE_SECRET_VALUES_SQL, values);
  const deploys = await deleted(query, PURGE_DEPLOYS_SQL, values);
  if (secretValues + deploys > 0) {
    await query(LOCK_COMPANY_SQL, [orgId]);
    const written = await query(AUDIT_PURGE_SQL, [orgId, newId(), envId, secretValues, deploys, AUDIT_ARCHIVED_ENV_PURGED, AUDIT_SOURCE]);
    if (written.length !== 1) throw new Error('the audit row of the purge was not written');
  }
  return { secretValues, deploys };
}

export interface PurgeStep extends PurgeCounts {
  /**
   * True only after a short step whose plain read (ARCHIVED_ENV_VALUES_LEFT_SQL, no lock) found no value and no deploy left: a value
   * skipped as locked by SKIP LOCKED keeps it false, so the environment is visited again.
   */
  readonly empty: boolean;
  /** The step was full for one of the tables: run it again. */
  readonly full: boolean;
}

/**
 * purgeArchivedEnv, and after a short step (fewer than `limit` deleted of each table) in the same transaction the check without a lock
 * whether any row is left (T-330 review). Null: not archived that long any more, or a restore holds it.
 */
export async function purgeArchivedEnvStep(
  query: Query,
  orgId: string,
  envId: string,
  cutoff: Date,
  limit: number,
  newId: () => string,
): Promise<PurgeStep | null> {
  const counts = await purgeArchivedEnv(query, orgId, envId, cutoff, limit, newId);
  if (counts === null) return null;
  if (counts.secretValues >= limit || counts.deploys >= limit) return { ...counts, empty: false, full: true };
  const left = await query(ARCHIVED_ENV_VALUES_LEFT_SQL, [orgId, envId]);
  return { ...counts, empty: left.length === 0, full: false };
}

export interface OrphanStep {
  /** Incidents closed (resolved, reason `orphaned`, no recovery message). */
  readonly closed: number;
  /** Incidents core refused to read (a broken column): they stay open and are logged by the caller. */
  readonly corruptIds: readonly string[];
  /** Candidates read (a full page means: run the step again). */
  readonly read: number;
}

/** A step of the walk of janitor.ts over the incidents of a company (T-330): the step and where the next page starts. */
export interface OrphanPage extends OrphanStep {
  /** The id of the last candidate read, corrupt or not (the `after` of the next page); null when none was read. */
  readonly lastId: string | null;
}

const stepOf = (page: OrphanPage): OrphanStep => ({ closed: page.closed, corruptIds: page.corruptIds, read: page.read });

export interface OrphanInput {
  /** The time of the closing, from the clock of the database in this transaction. */
  readonly at: number;
  /** The days of an environment not in `envDays` (the company's rules, else the janitor's parameter). */
  readonly orphanDays: number;
  /** T-339: orphan_close_days of the alert rules per environment (companyLifecycle). */
  readonly envDays?: ReadonlyMap<string, number>;
  readonly ackOnResolve: AckOnResolve;
  readonly limit: number;
  readonly newId: () => string;
  /** Only incidents after this id (the walk of the caller, T-330); null or absent: from the first. */
  readonly after?: string | null;
  /**
   * T-378: the logger of the realtime events, no default. A logger: every closing writes its `incident.resolved` event for the panel in
   * the statement of the closing (incidents/realtime.ts, stamped `at`); null: no event (tests of the statements only). janitor.ts passes it.
   */
  readonly realtime: Logger | null;
}

/**
 * Closes the open incidents of company `orgId` whose check went away at least `orphanDays` ago (statements.ts ORPHANS_SQL: the last sign
 * of the check), through core decideOrphanClosures: status resolved, a `resolved` event with reason `orphaned`, every timer cancelled,
 * and no notify outbox row (with `realtime`, T-378: one realtime row per closing). Each change is the one conditional UPDATE of the
 * engine (incidents/rows.ts); the rows are locked by the read, so a change that matches nothing is a defect and rolls the step back.
 * T-329: one audit row per closing (source `system`, reason `orphaned`).
 */
export async function closeOrphans(query: Query, orgId: string, input: OrphanInput): Promise<OrphanStep> {
  return stepOf(await closeOrphanPage(query, orgId, input));
}

/** closeOrphans, with the id of the last candidate read (T-330). */
export async function closeOrphanPage(query: Query, orgId: string, input: OrphanInput): Promise<OrphanPage> {
  const { at, orphanDays } = input;
  if (!Number.isFinite(at)) throw new RangeError('janitor clock is not a time');
  const envDays = input.envDays ?? new Map<string, number>();
  for (const days of [orphanDays, ...envDays.values()]) {
    if (!Number.isSafeInteger(days) || days < 1) throw new RangeError('janitor orphanDays out of range');
  }
  const envs = [...envDays.keys()];
  const rows = await query(ORPHANS_SQL, [
    orgId,
    new Date(at - orphanDays * DAY_MS),
    checkLimit(input.limit),
    envs,
    envs.map((env) => new Date(at - (envDays.get(env) ?? orphanDays) * DAY_MS)),
    checkAfter(input.after),
  ]);
  const candidates = rows.map((row) => ({
    incident: toIncident(row),
    orphanedSince: ms(row['orphaned_since']),
    lastRoundAt: ms(row['last_round_at']),
  }));
  return await closeByCore(query, orgId, input, candidates, (envId) => envDays.get(envId) ?? orphanDays, 'orphaned');
}

/** Why the janitor closed an incident, in the diff of its audit row (T-329): the check went away, or it was open too long. */
export type ClosingReason = 'orphaned' | 'max_open';

/**
 * The candidates closed by core decideOrphanClosures, one call per number of days (core takes one): status resolved, a `resolved` event
 * with reason `orphaned`, every timer cancelled, no notify outbox row (with `realtime`: one realtime row per closing, in its UPDATE).
 * Each change is the one conditional UPDATE of the engine; the rows are locked by the read, so a change that matches nothing is a defect
 * and rolls the step back. T-329: then one audit row per closing (AUDIT_CLOSINGS_SQL, `reason`), after FOR KEY SHARE on the company row;
 * nothing closed, no audit statement.
 */
async function closeByCore(
  query: Query,
  orgId: string,
  input: Pick<OrphanInput, 'at' | 'ackOnResolve' | 'newId' | 'realtime'>,
  candidates: readonly OrphanCandidate[],
  daysOf: (envId: string) => number,
  reason: ClosingReason,
): Promise<OrphanPage> {
  const groups = new Map<number, OrphanCandidate[]>();
  for (const candidate of candidates) {
    const days = daysOf(candidate.incident.envId);
    groups.set(days, [...(groups.get(days) ?? []), candidate]);
  }
  const closed: Closure[] = [];
  const corruptIds: string[] = [];
  for (const [days, group] of groups) {
    const decision = decideOrphanClosures({ at: input.at, orphanDays: days, candidates: group, ackOnResolve: input.ackOnResolve });
    if (decision.status === 'invalid') throw new RangeError(`orphan closing refused by core: ${decision.field}`);
    closed.push(...decision.closed);
    corruptIds.push(...decision.corruptIncidentIds);
  }
  closed.sort((a, b) => (a.incidentId < b.incidentId ? -1 : a.incidentId > b.incidentId ? 1 : 0));
  // T-378: with a logger, the incident.resolved event of each closing goes with its UPDATE (one statement, nothing added).
  const stamp = input.realtime === null ? null : { at: input.at, logger: input.realtime };
  for (const change of closed) {
    const update = changeStatementWithEvent(orgId, change, stamp);
    if ((await query(update.sql, update.values)).length === 0) throw new Error('an incident changed under its lock');
    const events = eventsStatement(orgId, change.incidentId, change.events, input.newId);
    if (events !== null) await query(events.sql, events.values);
  }
  if (closed.length > 0) {
    const byId = new Map(candidates.map((c) => [c.incident.id, c.incident]));
    const entries = closed.map((change) => {
      const incident = byId.get(change.incidentId);
      // core closes only the candidates it was given: an id it invented would be a defect, and the step rolls back
      if (incident === undefined) throw new Error('a closing of an incident that was not read');
      return { id: input.newId(), incident: incident.id, env: incident.envId, before: incident.status };
    });
    await query(LOCK_COMPANY_SQL, [orgId]);
    const written = await query(AUDIT_CLOSINGS_SQL, [orgId, JSON.stringify(entries), reason, AUDIT_INCIDENT_CLOSED, AUDIT_SOURCE]);
    if (written.length !== entries.length) throw new Error('the audit rows of the closings were not all written');
  }
  // The id comes from the row as the driver gave it (core reads the rest): a primary key, never null.
  const lastId = candidates.at(-1)?.incident.id;
  return { closed: closed.length, corruptIds, read: candidates.length, lastId: typeof lastId === 'string' ? lastId : null };
}

export interface OverAgeInput {
  /** The time of the closing, from the clock of the database in this transaction. */
  readonly at: number;
  /** max_open_days of an environment not in `envMaxOpenDays` (the company's rules); null: no limit. */
  readonly maxOpenDays: number | null;
  /** max_open_days per environment (companyLifecycle); null: no limit there. */
  readonly envMaxOpenDays: ReadonlyMap<string, number | null>;
  readonly ackOnResolve: AckOnResolve;
  readonly limit: number;
  readonly newId: () => string;
  /** Only incidents after this id (the walk of the caller, T-330); null or absent: from the first. */
  readonly after?: string | null;
  /** T-378: as OrphanInput.realtime. */
  readonly realtime: Logger | null;
}

/**
 * T-339: closes the open incidents of company `orgId` (any kind) that have been open at least max_open_days of their environment
 * (contract: "an incident open longer than this is closed by the janitor; null = never"). The closing is the orphan closing of core
 * (decideOrphanClosures with the start of the incident as the moment): the same `resolved` event (reason `orphaned`: core has no reason
 * of its own for the age), timers off, no recovery message; the audit row of the closing says `max_open` (T-329).
 */
export async function closeOverAge(query: Query, orgId: string, input: OverAgeInput): Promise<OrphanStep> {
  return stepOf(await closeOverAgePage(query, orgId, input));
}

/** closeOverAge, with the id of the last candidate read (T-330). */
export async function closeOverAgePage(query: Query, orgId: string, input: OverAgeInput): Promise<OrphanPage> {
  const { at, maxOpenDays, envMaxOpenDays } = input;
  if (!Number.isFinite(at)) throw new RangeError('janitor clock is not a time');
  for (const days of [maxOpenDays, ...envMaxOpenDays.values()]) {
    if (days !== null && (!Number.isSafeInteger(days) || days < 1)) throw new RangeError('janitor maxOpenDays out of range');
  }
  const cutoff = (days: number | null): Date | null => (days === null ? null : new Date(at - days * DAY_MS));
  const envs = [...envMaxOpenDays.keys()];
  if (maxOpenDays === null && envs.every((env) => envMaxOpenDays.get(env) === null)) return { closed: 0, corruptIds: [], read: 0, lastId: null };
  const rows = await query(OVER_AGE_SQL, [
    orgId,
    cutoff(maxOpenDays),
    envs,
    envs.map((env) => cutoff(envMaxOpenDays.get(env) ?? null)),
    checkLimit(input.limit),
    checkAfter(input.after),
  ]);
  const daysOf = (envId: string): number | null => (envMaxOpenDays.has(envId) ? (envMaxOpenDays.get(envId) ?? null) : maxOpenDays);
  const candidates = rows.map((row) => {
    const incident = toIncident(row);
    return { incident, orphanedSince: incident.startedAt, lastRoundAt: ms(row['last_round_at']) };
  });
  // A row only comes back with a limit (the statement), so daysOf is a number for every candidate; a null would be a defect.
  return await closeByCore(
    query,
    orgId,
    input,
    candidates,
    (envId) => {
      const days = daysOf(envId);
      if (days === null) throw new Error('an incident without an age limit was read for closing');
      return days;
    },
    'max_open',
  );
}

/** The lifecycle of an environment: orphan_close_days and max_open_days of its effective alert rules. */
export interface Lifecycle {
  readonly orphanDays: number;
  readonly maxOpenDays: number | null;
}

export interface CompanyLifecycle {
  /** An environment not listed in `byEnv`: the company defaults over the interim values. */
  readonly fallback: Lifecycle;
  readonly byEnv: ReadonlyMap<string, Lifecycle>;
  /** Unusable stored documents (the environment then has the interim lifecycle): part and field only, never content. */
  readonly problems: readonly (RulesProblem & { readonly envId: string | null })[];
}

/** Environments of a company read at most (the contract allows 100); one more row for the defaults. */
export const MAX_LIFECYCLE_ENVS = 1_000;

/**
 * The lifecycle per environment of company `orgId` (T-339): interim -> company defaults -> override of the environment, the same
 * resolution as the incident engine (incidents/alert-rules.ts resolveRules); an unusable document fails closed to the interim values
 * for its environment. `interimOrphanDays` is the janitor's answered value (BUSINESS_LOGIC 4, 7 days).
 */
export async function companyLifecycle(query: Query, orgId: string, interimOrphanDays: number): Promise<CompanyLifecycle> {
  const interim: AlertRules = { ...INTERIM_ALERT_RULES, orphanCloseDays: interimOrphanDays };
  const rows = await query(LIFECYCLE_RULES_SQL, [orgId, MAX_LIFECYCLE_ENVS + 1]);
  const head = rows.find((row) => row['part'] === 'd');
  const defaults: ParsedPart | null = head === undefined ? null : parseRulesPart(head['doc'] ?? undefined);
  const problems: (RulesProblem & { readonly envId: string | null })[] = [];
  const of = (rules: AlertRules): Lifecycle => ({ orphanDays: rules.orphanCloseDays, maxOpenDays: rules.maxOpenDays });
  const base = resolveRules(defaults, null, interim);
  if (base.problem !== null) problems.push({ ...base.problem, envId: null });
  const byEnv = new Map<string, Lifecycle>();
  for (const row of rows) {
    if (row['part'] !== 'e' || typeof row['env_id'] !== 'string') continue;
    const envId = row['env_id'];
    const override = row['doc'] === null || row['doc'] === undefined ? null : parseRulesPart(row['doc']);
    const resolved = resolveRules(defaults, override, interim);
    if (resolved.problem !== null && resolved.problem.part !== 'defaults') problems.push({ ...resolved.problem, envId });
    byEnv.set(envId, of(resolved.rules));
  }
  return { fallback: of(base.rules), byEnv, problems };
}
