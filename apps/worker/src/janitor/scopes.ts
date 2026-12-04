// The scope janitor (Q-65, T-177): 30 days after an environment was archived (when it can no longer be restored) its id is removed from
// the env scopes of memberships, api_tokens and invites. Until then the id stays (a restore brings everything back as it was) and grants
// nothing: every reader skips archived environments.
//
// dozor_system finds the companies with such environments (environments: org_id, id, archived_at), dozor_app does the work in the scope of
// each company, one transaction per company:
//   1. the row of the company FOR NO KEY UPDATE: an archive, a restore, a token or invite creation and the acceptance of an invite of the
//      company wait (they take the same lock first), so a restore at the very end of the window and the strip never interleave;
//   2. one statement per table, in the lock order of T-165 (memberships, api_tokens, invites): at most `rowsPerStatement` rows, locked,
//      their archived ids removed, and an audit_log row per changed row written by the same statement (actor `system`).
// The condition is evaluated in the statement itself against the environments as they are at that moment, so the strip is idempotent: a
// second run, or a second worker that waited for the company row, finds nothing to change. A list that named only archived environments
// becomes empty, which grants nothing; it never becomes "every environment" (scope_kind stays 'list').
// Wiring into worker.ts (a timer on the scheduler instance) is T-238.
import type { AppDatabase, Scope, SystemDatabase } from '@dozor/database/client';
import { z } from 'zod';
import type { Logger } from '../logger.ts';

/** How long an archived environment can be restored (apps/api/src/modules/services/archive.ts RESTORE_MS, inclusive). */
export const RESTORE_MS = 30 * 24 * 60 * 60 * 1000;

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
  readonly now?: () => number;
  /** After how long an archived environment leaves the scopes; never shorter than the restore window. Default RESTORE_MS. */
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

/** Companies with an environment archived before the cutoff, after the cursor, in order of id. */
export const COMPANIES_SQL = `SELECT DISTINCT org_id FROM environments
  WHERE archived_at IS NOT NULL AND archived_at < $1 AND ($2::uuid IS NULL OR org_id > $2::uuid)
  ORDER BY org_id LIMIT $3`;

export const LOCK_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE';

/**
 * ONE statement for one table of one company. $1 company, $2 cutoff, $3 row limit, $4 audit action, $5 object type, $6 audit source.
 * array_agg over no environment is NULL, and `&& NULL` matches no row. Identifiers come from TABLES only, never from input.
 */
export function stripSql(t: Table): string {
  return `WITH archived AS (
    SELECT array_agg(e.id) AS ids FROM environments e WHERE e.org_id = $1 AND e.archived_at IS NOT NULL AND e.archived_at < $2
  ), target AS (
    SELECT s.${t.key} AS key, s.env_scope AS before FROM ${t.table} s CROSS JOIN archived a
     WHERE s.org_id = $1 AND s.scope_kind = 'list' AND s.env_scope && a.ids
     ORDER BY s.${t.key} LIMIT $3
     FOR NO KEY UPDATE OF s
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

/** The archive time before which an environment leaves the scopes. A clock that is not a finite number stops the run (never strips all). */
export function cutoffOf(nowMs: number, graceMs: number): Date {
  if (!Number.isFinite(nowMs)) throw new RangeError('scope janitor: the clock is not a finite number');
  const cutoff = new Date(nowMs - graceMs);
  if (Number.isNaN(cutoff.getTime())) throw new RangeError('scope janitor: the cutoff is not a valid time');
  return cutoff;
}

const OrgRow = z.object({ org_id: z.uuid() });

export class ScopeJanitor {
  readonly #o: ScopeJanitorOptions;
  readonly #graceMs: number;
  readonly #companies: number;
  readonly #rows: number;
  readonly #timeoutMs: number;
  /** The last company handled in the current pass; null: the pass starts from the first company. */
  #cursor: string | null = null;

  constructor(options: ScopeJanitorOptions) {
    this.#o = options;
    this.#graceMs = positive('graceMs', options.graceMs ?? RESTORE_MS);
    // Stripping before the restore window ends would take ids from a scope that a restore is still promised to bring back.
    if (this.#graceMs < RESTORE_MS) throw new RangeError('scope janitor: graceMs is shorter than the restore window');
    this.#companies = positive('companiesPerRun', options.companiesPerRun ?? 50);
    this.#rows = positive('rowsPerStatement', options.rowsPerStatement ?? 500);
    this.#timeoutMs = positive('scopeTimeoutMs', options.scopeTimeoutMs ?? 30_000);
  }

  get cursor(): string | null {
    return this.#cursor;
  }

  /** One bounded run: at most `companiesPerRun` companies, at most `rowsPerStatement` rows per table and company. */
  async run(): Promise<JanitorReport> {
    const cutoff = cutoffOf((this.#o.now ?? Date.now)(), this.#graceMs);
    const rows = await this.#o.system.system(({ query }) => query(COMPANIES_SQL, [cutoff, this.#cursor, this.#companies]), { timeoutMs: this.#timeoutMs });
    const orgIds = rows.map((row) => OrgRow.parse(row).org_id);
    const total = { memberships: 0, apiTokens: 0, invites: 0 };
    let companies = 0;
    let failed = 0;
    let unfinished = false;
    for (const orgId of orgIds) {
      try {
        const done = await this.#o.app.tenant(orgId, { timeoutMs: this.#timeoutMs }, (scope) => this.strip(scope, orgId, cutoff));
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
  async strip(scope: Pick<Scope<unknown>, 'query'>, orgId: string, cutoff: Date): Promise<{ stripped: Stripped; more: boolean }> {
    const stripped = { memberships: 0, apiTokens: 0, invites: 0 };
    // The company is gone (deleted since it was found): nothing to do.
    if ((await scope.query(LOCK_COMPANY_SQL, [orgId])).length === 0) return { stripped, more: false };
    let more = false;
    for (const table of TABLES) {
      const changed = await scope.query(stripSql(table), [orgId, cutoff, this.#rows, AUDIT_ACTION, table.objectType, AUDIT_SOURCE]);
      stripped[table.field] = changed.length;
      if (changed.length >= this.#rows) more = true;
    }
    return { stripped, more };
  }
}
