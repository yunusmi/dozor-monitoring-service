// The scope janitor (Q-65, T-177): more than 30 days after an environment was archived (when it can no longer be restored) its id is
// removed from the env scopes of memberships, api_tokens and invites. Until then the id stays (a restore brings everything back as it
// was) and grants nothing: every reader skips archived environments. The wait is 31 days by default, as for the purge of the janitor of
// T-058 (STRIP_AFTER_MS below), counted on the database clock (now() inside the statements).
//
// dozor_system finds the companies with such environments (environments: org_id, id, archived_at), dozor_app does the work in the scope of
// each company, one transaction per company:
//   1. a plain read (no lock) whether any scope still names such an environment; a company with nothing left is not locked;
//   2. the row of the company FOR NO KEY UPDATE, so that an archive or a restore of the company (which take it first) never interleaves
//      with the strip;
//   3. one statement per table (memberships, api_tokens, invites): at most `rowsPerStatement` rows, locked FOR NO KEY UPDATE SKIP LOCKED,
//      their archived ids removed, and an audit_log row per changed row written by the same statement (actor `system`).
// Lock order: a request locks its member's row FOR SHARE (the pipeline, every non-GET) or its token row and then the company row; the
// janitor takes the company row first. It never WAITS for a scope row: one held by a request in flight is skipped and taken on the next
// pass (the company is found again while its archived environment is there). After the company row it waits for nothing, so the two
// orders cannot deadlock.
// The condition is evaluated in the statement itself against the environments as they are at that moment, so the strip is idempotent: a
// second run, or a second worker that waited for the company row, finds nothing to change. A list that named only archived environments
// becomes empty, which grants nothing; it never becomes "every environment" (scope_kind stays 'list'). The database lets the scope of an
// invite or a token only narrow (migration 0003-95).
// Run by worker.ts (ScopeJanitorTimer, T-238) next to the janitor of T-058 on the scheduler instance; its stop aborts a run between and
// inside companies (`run(signal)`).
import { RESTORE_MS } from '@dozor/core/environments';
import type { AppDatabase, Scope, SystemDatabase } from '@dozor/database/client';
import { z } from 'zod';
import { ARCHIVED_ENV_PURGE_AFTER_MS } from '../jobs/janitor/params.ts';
import type { Logger } from '../logger.ts';

/** How long an archived environment can be restored (inclusive): the one value of core that the API archive and restore use too. */
export { RESTORE_MS };

/**
 * The default wait before the strip: the purge delay of the janitor (jobs/janitor/params.ts, 31 days, DECISIONS 2026-12-09). The API
 * restore judges the window on the database clock, as the strip does (T-296: archived_at is written by now() and compared with now()),
 * but now() is the start of its transaction, taken BEFORE it waits for the company row, which the strip holds: at exactly 30 days a
 * restore could wait for a strip and then succeed with its ids already gone from the scopes. The extra day keeps the two apart.
 */
export const STRIP_AFTER_MS = ARCHIVED_ENV_PURGE_AFTER_MS;

/**
 * INTERIM (no source value fits a job of the worker; audit_log.source is one of web, ios, android, api): the audit rows of the janitor
 * carry `api` with actor_type `system`. Open for the owner; a value of its own needs a migration of audit_log_source_check.
 */
export const AUDIT_SOURCE = 'api';
export const AUDIT_ACTION = 'janitor.archived_env_scope';

export interface ScopeJanitorOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  /** After how long an archived environment leaves the scopes; never shorter than the restore window. Default STRIP_AFTER_MS. */
  readonly graceMs?: number;
  /** Companies handled by one run. Default 50. */
  readonly companiesPerRun?: number;
  /** Rows changed by one statement (per table and company). Default 500. */
  readonly rowsPerStatement?: number;
  readonly scopeTimeoutMs?: number;
}

export interface Stripped {
  readonly memberships: number;
  readonly apiTokens: number;
  readonly invites: number;
}

export interface JanitorReport extends Stripped {
  /** Companies whose transaction committed. */
  readonly companies: number;
  /** Companies whose transaction failed (logged; tried again on the next pass). */
  readonly failed: number;
  /** The pass over all companies is complete; the next run starts from the first company again. */
  readonly wrapped: boolean;
}

interface Table {
  readonly table: 'memberships' | 'api_tokens' | 'invites';
  /** The key of a row within the company. */
  readonly key: 'user_id' | 'id';
  readonly objectType: 'member' | 'api_token' | 'invite';
  readonly field: keyof Stripped;
}

/** Lock order of T-165: memberships before API tokens, invites after them. */
export const TABLES: readonly Table[] = [
  { table: 'memberships', key: 'user_id', objectType: 'member', field: 'memberships' },
  { table: 'api_tokens', key: 'id', objectType: 'api_token', field: 'apiTokens' },
  { table: 'invites', key: 'id', objectType: 'invite', field: 'invites' },
];

/** The archive time before which an environment leaves the scopes, on the database clock; `$n` is the grace in seconds. */
const cutoff = (n: number): string => `now() - make_interval(secs => $${String(n)})`;

/** Companies with an environment archived before the cutoff, after the cursor, in order of id. $1 grace (s), $2 cursor, $3 limit. */
export const COMPANIES_SQL = `SELECT DISTINCT org_id FROM environments
  WHERE archived_at IS NOT NULL AND archived_at < ${cutoff(1)} AND ($2::uuid IS NULL OR org_id > $2::uuid)
  ORDER BY org_id LIMIT $3`;

/** The ids of the archived environments past the cutoff, of company $1, grace $2 (an array_agg over none is NULL: `&& NULL` matches nothing). */
const ARCHIVED_CTE = `archived AS (
    SELECT array_agg(e.id) AS ids FROM environments e WHERE e.org_id = $1 AND e.archived_at IS NOT NULL AND e.archived_at < ${cutoff(2)}
  )`;

/** Whether any scope of company $1 still names such an environment. A plain read: nothing is locked. */
export const PENDING_SQL = `WITH ${ARCHIVED_CTE}
  SELECT (${TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t.table} s CROSS JOIN archived a WHERE s.org_id = $1 AND s.scope_kind = 'list' AND s.env_scope && a.ids)`).join(' OR ')}) AS pending`;

export const LOCK_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE';

/**
 * ONE statement for one table of one company. $1 company, $2 grace (s), $3 row limit, $4 audit action, $5 object type, $6 audit source.
 * Identifiers come from TABLES only, never from input.
 */
export function stripSql(t: Table): string {
  return `WITH ${ARCHIVED_CTE}, target AS (
    SELECT s.${t.key} AS key, s.env_scope AS before FROM ${t.table} s CROSS JOIN archived a
     WHERE s.org_id = $1 AND s.scope_kind = 'list' AND s.env_scope && a.ids
     ORDER BY s.${t.key} LIMIT $3
     FOR NO KEY UPDATE OF s SKIP LOCKED
  ), changed AS (
    UPDATE ${t.table} s SET env_scope = ARRAY(SELECT i FROM unnest(s.env_scope) AS i WHERE NOT i = ANY (a.ids))
      FROM target g CROSS JOIN archived a
     WHERE s.org_id = $1 AND s.${t.key} = g.key
    RETURNING s.${t.key} AS key, g.before, s.env_scope AS after
  )
  INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  SELECT $1, gen_random_uuid(), 'system', NULL, $4, $5, c.key::text, NULL,
         jsonb_build_object('before', jsonb_build_object('env_scope', to_jsonb(c.before)), 'after', jsonb_build_object('env_scope', to_jsonb(c.after))), $6
    FROM changed c
  RETURNING object_id`;
}

const positive = (name: string, value: number): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`scope janitor: ${name} must be a positive integer`);
  return value;
};

const OrgRow = z.object({ org_id: z.uuid() });
const PendingRow = z.object({ pending: z.boolean() });

export class ScopeJanitor {
  readonly #o: ScopeJanitorOptions;
  /** The grace in seconds, as the statements take it. */
  readonly #graceS: number;
  readonly #companies: number;
  readonly #rows: number;
  readonly #timeoutMs: number;
  /** The last company handled in the current pass; null: the pass starts from the first company. */
  #cursor: string | null = null;

  constructor(options: ScopeJanitorOptions) {
    this.#o = options;
    const graceMs = positive('graceMs', options.graceMs ?? STRIP_AFTER_MS);
    // Stripping before the restore window ends would take ids from a scope that a restore is still promised to bring back.
    if (graceMs < RESTORE_MS) throw new RangeError('scope janitor: graceMs is shorter than the restore window');
    this.#graceS = graceMs / 1000;
    this.#companies = positive('companiesPerRun', options.companiesPerRun ?? 50);
    this.#rows = positive('rowsPerStatement', options.rowsPerStatement ?? 500);
    this.#timeoutMs = positive('scopeTimeoutMs', options.scopeTimeoutMs ?? 30_000);
  }

  get cursor(): string | null {
    return this.#cursor;
  }

  /**
   * One bounded run: at most `companiesPerRun` companies, at most `rowsPerStatement` rows per table and company. `signal` (the stop of
   * the worker, T-238): checked before the list and before every company, and passed to their scopes, so an abort ends the statement in
   * flight (its transaction rolls back; the strip is idempotent) and starts nothing more. The cursor stays before an unfinished company.
   */
  async run(signal?: AbortSignal): Promise<JanitorReport> {
    const total = { memberships: 0, apiTokens: 0, invites: 0 };
    const stopped = (): boolean => signal?.aborted === true;
    if (stopped()) return { companies: 0, failed: 0, wrapped: false, ...total };
    const options = { timeoutMs: this.#timeoutMs, ...(signal === undefined ? {} : { signal }) };
    const rows = await this.#o.system.system(({ query }) => query(COMPANIES_SQL, [this.#graceS, this.#cursor, this.#companies]), options);
    const orgIds = rows.map((row) => OrgRow.parse(row).org_id);
    let companies = 0;
    let failed = 0;
    let unfinished = false;
    for (const orgId of orgIds) {
      if (stopped()) {
        unfinished = true;
        break;
      }
      try {
        const done = await this.#o.app.tenant(orgId, options, (scope) => this.strip(scope, orgId));
        companies += 1;
        total.memberships += done.stripped.memberships;
        total.apiTokens += done.stripped.apiTokens;
        total.invites += done.stripped.invites;
        // A company with more rows than one statement takes: the next run starts with it again (the cursor stays before it).
        if (done.more) {
          unfinished = true;
          break;
        }
      } catch (error) {
        // Ended by the stop: not a failure; the company is taken again on the next run (the cursor stays before it).
        if (stopped()) {
          unfinished = true;
          break;
        }
        // One company that fails does not stop the others; it is tried again on the next pass.
        failed += 1;
        this.#o.logger.error('janitor.scopes_failed', error, { orgId });
      }
      this.#cursor = orgId;
    }
    const wrapped = !unfinished && orgIds.length < this.#companies;
    if (wrapped) this.#cursor = null;
    const report = { companies, failed, wrapped, ...total };
    if (total.memberships + total.apiTokens + total.invites > 0 || failed > 0) this.#o.logger.info('janitor.scopes_stripped', report);
    return report;
  }

  /** The work in the scope of one company; `more`: a statement hit its row limit. */
  async strip(scope: Pick<Scope<unknown>, 'query'>, orgId: string): Promise<{ stripped: Stripped; more: boolean }> {
    const stripped = { memberships: 0, apiTokens: 0, invites: 0 };
    const [pending] = await scope.query(PENDING_SQL, [orgId, this.#graceS]);
    if (pending === undefined || !PendingRow.parse(pending).pending) return { stripped, more: false };
    // The company is gone (deleted since it was found): nothing to do.
    if ((await scope.query(LOCK_COMPANY_SQL, [orgId])).length === 0) return { stripped, more: false };
    let more = false;
    for (const table of TABLES) {
      const changed = await scope.query(stripSql(table), [orgId, this.#graceS, this.#rows, AUDIT_ACTION, table.objectType, AUDIT_SOURCE]);
      stripped[table.field] = changed.length;
      if (changed.length >= this.#rows) more = true;
    }
    return { stripped, more };
  }
}
