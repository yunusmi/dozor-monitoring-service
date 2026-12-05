// The janitor (T-058): closes orphaned incidents and deletes what the retention rules say is over, on a timer, with no leader. Like the
// other sweeps of the worker, dozor_system finds the companies (orgs.id) and the archived environments (environments: org_id, id,
// archived_at) of all companies, and dozor_app does every change in the scope of ONE company:
//   per company, in this order, each step its own short transaction, repeated while it comes back full (at most `stepsPerTask` times):
//     1. orphaned incidents closed (tasks.ts closeOrphans, BUSINESS_LOGIC 4: 7 days);
//     2. decided check_rounds past the results retention (keeping the newest the engine may read);
//     3. heartbeat_runs past their window (keeping what the heartbeat sweep reads);
//     4. ack tokens and invites ended more than 90 days ago (Q-62);
//   then the environments archived more than 30 days ago (Q-65): their per-environment secret values.
// Two workers at the same time split the rows (FOR UPDATE / FOR NO KEY UPDATE SKIP LOCKED in every statement, statements.ts) and never
// do a thing twice: every rule is evaluated again by the statement that changes the row. A failed step is logged and the next one goes
// on; it is tried again on a later pass. A pass over all companies takes several ticks (`companiesPerTick`); a cursor carries it.
// The janitor reads audit_log times and never writes or deletes an audit row. Every cutoff comes from the clock of the database, read
// once per tick: a slow tick only deletes less, never more.
// Wiring into worker.ts is not part of T-058 (owns: jobs/**); see README.md for it and for what is not done.
import { uuidv7, type AppDatabase, type SystemDatabase } from '@dozor/database/client';
import { z } from 'zod';
import type { Logger } from '../../logger.ts';
import { checkJanitorParams, type JanitorParams } from './params.ts';
import { ARCHIVED_ENVS_SQL, CLOCK_SQL, COMPANIES_SQL } from './statements.ts';
import {
  closeOrphans,
  MAX_ROWS_PER_STATEMENT,
  pruneAckTokens,
  pruneHeartbeatRuns,
  pruneInvites,
  pruneRounds,
  purgeArchivedEnv,
  type Query,
} from './tasks.ts';

/** The two scopes the janitor needs, as plain query callbacks (tests replace them). */
export interface JanitorDatabases {
  /** dozor_system: all companies, granted columns only. */
  system<T>(fn: (query: Query) => Promise<T>): Promise<T>;
  /** dozor_app in the scope of one company (RLS), one transaction. */
  tenant<T>(orgId: string, fn: (query: Query) => Promise<T>): Promise<T>;
}

export function janitorDatabases(app: AppDatabase<unknown>, system: SystemDatabase<unknown>, timeoutMs: number): JanitorDatabases {
  return {
    system: <T>(fn: (query: Query) => Promise<T>): Promise<T> => system.system(({ query }) => fn(query), { timeoutMs }),
    tenant: <T>(orgId: string, fn: (query: Query) => Promise<T>): Promise<T> =>
      app.tenant(orgId, { timeoutMs }, ({ query }) => fn(query)),
  };
}

export interface JanitorOptions {
  readonly db: JanitorDatabases;
  readonly logger: Logger;
  /** Required, no default: the heartbeat window is open (params.ts). Checked at construction; a wrong value throws. */
  readonly params: JanitorParams;
  /** Default 60 s. */
  readonly tickMs?: number;
  /** Rows one statement may change. Default 500, at most MAX_ROWS_PER_STATEMENT. */
  readonly rowsPerStatement?: number;
  /** Statements of one task per company and tick. Default 10. */
  readonly stepsPerTask?: number;
  /** Companies per tick. Default 100. */
  readonly companiesPerTick?: number;
  /** Archived environments per tick. Default 100. */
  readonly environmentsPerTick?: number;
  /** Ids of the incident events (tests). */
  readonly newId?: () => string;
}

export type Task = 'orphans' | 'rounds' | 'heartbeat_runs' | 'ack_tokens' | 'invites' | 'archived_env';

export interface JanitorReport {
  readonly companies: number;
  readonly environments: number;
  readonly orphansClosed: number;
  readonly orphansCorrupt: number;
  readonly rounds: number;
  readonly heartbeatRuns: number;
  readonly ackTokens: number;
  readonly invites: number;
  readonly secretValues: number;
  /** Steps that threw (logged; tried again on a later pass). */
  readonly failed: number;
}

type Counters = { -readonly [K in keyof JanitorReport]: JanitorReport[K] };

const positive = (name: string, value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number => {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new RangeError(`janitor option ${name} out of range`);
  return v;
};

const ClockRow = z.object({ now_at: z.date() });
const CompanyRow = z.object({ id: z.guid() });
const EnvRow = z.object({ org_id: z.guid(), id: z.guid() });

export class Janitor {
  readonly #db: JanitorDatabases;
  readonly #logger: Logger;
  readonly #params: JanitorParams;
  readonly #tickMs: number;
  readonly #rows: number;
  readonly #steps: number;
  readonly #companiesPerTick: number;
  readonly #environmentsPerTick: number;
  readonly #newId: () => string;
  #companyCursor: string | null = null;
  #envCursor: { orgId: string; id: string } | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  #stopRequested = false;

  constructor(options: JanitorOptions) {
    this.#db = options.db;
    this.#logger = options.logger;
    this.#params = checkJanitorParams(options.params);
    this.#tickMs = positive('tickMs', options.tickMs, 60_000);
    this.#rows = positive('rowsPerStatement', options.rowsPerStatement, 500, MAX_ROWS_PER_STATEMENT);
    this.#steps = positive('stepsPerTask', options.stepsPerTask, 10);
    this.#companiesPerTick = positive('companiesPerTick', options.companiesPerTick, 100);
    this.#environmentsPerTick = positive('environmentsPerTick', options.environmentsPerTick, 100);
    this.#newId = options.newId ?? uuidv7;
  }

  /** Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#stopRequested = false;
    const loop = (): void => {
      if (this.#stopped) return;
      this.#running = this.tick()
        .catch((error: unknown) => this.#logger.error('janitor.tick_failed', error))
        .finally(() => {
          this.#running = null;
          if (!this.#stopped) this.#timer = setTimeout(loop, this.#tickMs);
        });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopRequested = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  async tick(): Promise<JanitorReport> {
    const c: Counters = {
      companies: 0,
      environments: 0,
      orphansClosed: 0,
      orphansCorrupt: 0,
      rounds: 0,
      heartbeatRuns: 0,
      ackTokens: 0,
      invites: 0,
      secretValues: 0,
      failed: 0,
    };
    const now = await this.#db.system(async (query) => ClockRow.parse((await query(CLOCK_SQL))[0]).now_at.getTime());
    const p = this.#params;
    const roundsCutoff = new Date(now - p.roundsRetentionMs);
    const runsCutoff = new Date(now - p.heartbeatRunsRetentionMs);
    const tokensCutoff = new Date(now - p.endedTokensRetentionMs);
    const envCutoff = new Date(now - p.archivedEnvPurgeAfterMs);

    const companies = await this.#db.system(async (query) =>
      (await query(COMPANIES_SQL, [this.#companyCursor, this.#companiesPerTick])).map((row) => CompanyRow.parse(row).id),
    );
    this.#companyCursor = companies.length < this.#companiesPerTick ? null : (companies.at(-1) ?? null);
    for (const orgId of companies) {
      if (this.#stopRequested) break;
      c.companies += 1;
      await this.#repeat(
        c,
        orgId,
        'orphans',
        async (query) => {
          const at = ClockRow.parse((await query(CLOCK_SQL))[0]).now_at.getTime();
          return closeOrphans(query, orgId, {
            at,
            orphanDays: p.orphanCloseDays,
            ackOnResolve: p.ackOnResolve,
            limit: this.#rows,
            newId: this.#newId,
          });
        },
        (step) => {
          c.orphansClosed += step.closed;
          c.orphansCorrupt += step.corruptIds.length;
          if (step.corruptIds.length > 0) this.#logger.warn('janitor.orphan_corrupt', { orgId, incidentIds: step.corruptIds });
          // A page of corrupt rows only would come back the same: the next pass looks again.
          return step.read === this.#rows && step.closed > 0;
        },
      );
      await this.#prune(c, orgId, 'rounds', 'rounds', (query) => pruneRounds(query, orgId, roundsCutoff, p.keepNewestRounds, this.#rows));
      await this.#prune(c, orgId, 'heartbeat_runs', 'heartbeatRuns', (query) => pruneHeartbeatRuns(query, orgId, runsCutoff, this.#rows));
      await this.#prune(c, orgId, 'ack_tokens', 'ackTokens', (query) => pruneAckTokens(query, orgId, tokensCutoff, this.#rows));
      await this.#prune(c, orgId, 'invites', 'invites', (query) => pruneInvites(query, orgId, tokensCutoff, this.#rows));
    }

    const after = this.#envCursor;
    const envs = await this.#db.system(async (query) =>
      (await query(ARCHIVED_ENVS_SQL, [envCutoff, after?.orgId ?? null, after?.id ?? null, this.#environmentsPerTick])).map((row) => {
        const env = EnvRow.parse(row);
        return { orgId: env.org_id, id: env.id };
      }),
    );
    this.#envCursor = envs.length < this.#environmentsPerTick ? null : (envs.at(-1) ?? null);
    for (const env of envs) {
      if (this.#stopRequested) break;
      c.environments += 1;
      await this.#repeat(
        c,
        env.orgId,
        'archived_env',
        (query) => purgeArchivedEnv(query, env.orgId, env.id, envCutoff, this.#rows),
        (n) => {
          if (n === null) return false;
          c.secretValues += n;
          return n === this.#rows;
        },
        { envId: env.id },
      );
    }
    if (c.failed > 0 || c.orphansClosed > 0 || c.secretValues > 0) this.#logger.info('janitor.tick', { ...c });
    return c;
  }

  /** A delete step repeated while it comes back full; the count goes to `field`. */
  #prune(
    c: Counters,
    orgId: string,
    task: Task,
    field: 'rounds' | 'heartbeatRuns' | 'ackTokens' | 'invites',
    step: (query: Query) => Promise<number>,
  ): Promise<void> {
    return this.#repeat(c, orgId, task, step, (n) => {
      c[field] += n;
      return n === this.#rows;
    });
  }

  /**
   * At most `stepsPerTask` transactions of one task. `committed` sees the result of a step after its transaction committed (so a count
   * is never one of a rolled back step) and answers whether to go on. A throw ends the task for this tick.
   */
  async #repeat<T>(
    c: Counters,
    orgId: string,
    task: Task,
    step: (query: Query) => Promise<T>,
    committed: (result: T) => boolean,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    for (let i = 0; i < this.#steps && !this.#stopRequested; i += 1) {
      let result: T;
      try {
        result = await this.#db.tenant(orgId, step);
      } catch (error) {
        c.failed += 1;
        this.#logger.error('janitor.step_failed', error, { orgId, task, ...fields });
        return;
      }
      if (!committed(result)) return;
    }
  }
}
