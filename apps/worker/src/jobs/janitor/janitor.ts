// The janitor (T-058): closes orphaned incidents and deletes what the retention rules say is over, on a timer, with no leader. Like the
// other sweeps of the worker, dozor_system finds the companies (orgs.id) and the archived environments (environments: org_id, id,
// archived_at) of all companies, and dozor_app does every change in the scope of ONE company:
//   per company, in this order, each step its own short transaction, repeated while it comes back full (at most `stepsPerTask` times):
//     1. orphaned incidents closed (tasks.ts closeOrphans, BUSINESS_LOGIC 4: 7 days, or orphan_close_days of the alert rules of the
//        incident's environment, T-339), then incidents open longer than max_open_days of their environment (closeOverAge; null: never);
//        each closing writes its `incident.resolved` realtime event in its own UPDATE (T-378);
//     2. decided check_rounds past the results retention (keeping the newest the engine may read);
//     3. heartbeat_runs past their window (keeping what the heartbeat sweep reads);
//     4. ack tokens and invites ended more than 90 days ago (Q-62);
//     5. as dozor_system, naming the company in every statement (T-329, migration 0004-19): audit entries older than 365 days (Q-62),
//        the newest agents.trafficDep entry of each pair kept;
//   then the environments archived more than 30 days ago (Q-65): their per-environment secret values and, since T-329, their deploys
//   (one a read without a lock confirmed empty is remembered with its archived_at and not visited again, T-330);
//   then, as dozor_system across companies and accounts (T-358, migration 0004-06), the idempotency keys an hour past their expiry
//   (params.ts IDEMPOTENCY_KEYS_GRACE_MS), (T-329, migration 0004-19) the account tokens that ended more than 90 days ago, and (T-461,
//   Q-98, migration 0004-24) the addresses companies were created from (org_signups) older than 90 days (SIGNUP_ADDRESS_DAYS of the
//   database package; the cutoff is the database's own now(), and a trigger refuses dozor_system a younger row); each table at most
//   `stepsPerTask` statements of `rowsPerStatement` per tick. The outbox is never pruned (Q-141: finished rows are kept forever).
// Audit rows (T-329, Q-62 item 5, source `system`): one per incident closed and one per purge step that deleted something (tasks.ts).
// Two workers at the same time walk the same companies (they do not split the work); that is safe, never doing a thing twice, because
// every rule is evaluated again by the statement that changes the row (statements.ts). Most statements lock FOR UPDATE / FOR NO KEY UPDATE
// SKIP LOCKED; the deletes of heartbeat_runs and of the idempotency keys cannot (their role has no UPDATE right, which a row lock needs):
// they lock their rows themselves, so a second worker waits for one bounded statement and deletes nothing twice. A failed step is logged
// and the next one goes on; it is tried again on a later pass. A tick visits companies after a cursor until its time budget is spent
// (T-260, T-058 review m2: a pass over many companies takes more ticks, not a fixed number of companies per tick), and `rounds` and the
// two walks over incidents (orphans, max_open: after the last incident of a full page, so corrupt rows never hide later ones, T-330)
// go on past `stepsPerTask` while the budget lasts. A stop ends the tick after the step in flight; the cursor stays at the last company
// finished (the company the stop cut is taken again, T-330), and the archived environments are not listed after a stop.
// Wired by T-260 into worker.ts (runs with the scheduler).
// Every cutoff comes from the clock of the database, read once per tick: a slow tick only deletes less, never more.
import { performance } from 'node:perf_hooks';
import { uuidv7, type AppDatabase, type SystemDatabase } from '@dozor/database/client';
import { deleteExpiredSignups } from '@dozor/database/models/operator';
import { z } from 'zod';
import type { Logger } from '../../logger.ts';
import { checkJanitorParams, type JanitorParams } from './params.ts';
import { ACCOUNT_TOKEN_TABLES, type AccountTokenTable, ARCHIVED_ENVS_SQL, CLOCK_SQL, COMPANIES_SQL } from './statements.ts';
import {
  closeOrphanPage,
  closeOverAgePage,
  type CompanyLifecycle,
  companyLifecycle,
  MAX_ROWS_PER_STATEMENT,
  type OrphanPage,
  pruneAccountIdempotencyKeys,
  pruneAccountTokens,
  pruneAckTokens,
  pruneAuditLog,
  pruneHeartbeatRuns,
  pruneIdempotencyKeys,
  pruneInvites,
  pruneRounds,
  purgeArchivedEnvStep,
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
  /** Statements of one task per company and tick. Default 10. `rounds` goes on past it while it comes back full and the budget lasts. */
  readonly stepsPerTask?: number;
  /** Companies read by one list statement of dozor_system (a page). Default 100. How many are visited is bounded by `budgetMs`. */
  readonly companiesPerTick?: number;
  /**
   * Time one tick may spend on companies, by `clock` (T-260, T-058 review m2). Default 30 s. The first company of a tick is always
   * visited (a pass always moves on); the cursor stays at the last company visited, the next tick goes on after it.
   */
  readonly budgetMs?: number;
  /** A monotonic clock of the process for the budget (tests). Default performance.now. */
  readonly clock?: () => number;
  /** Archived environments per tick. Default 100. */
  readonly environmentsPerTick?: number;
  /** Ids of the incident events (tests). */
  readonly newId?: () => string;
}

export type Task =
  | 'orphans'
  | 'max_open'
  | 'rounds'
  | 'heartbeat_runs'
  | 'ack_tokens'
  | 'invites'
  | 'archived_env'
  | 'idempotency_keys'
  | 'account_idempotency_keys'
  | 'audit_log'
  | 'org_signups'
  | AccountTokenTable['task'];

export interface JanitorReport {
  readonly companies: number;
  readonly environments: number;
  readonly orphansClosed: number;
  readonly orphansCorrupt: number;
  /** Incidents closed for their age (max_open_days of the alert rules, T-339). */
  readonly overAgeClosed: number;
  readonly rounds: number;
  readonly heartbeatRuns: number;
  readonly ackTokens: number;
  readonly invites: number;
  readonly secretValues: number;
  /** Deploys of archived environments deleted (T-329). */
  readonly deploys: number;
  /** Expired idempotency keys of companies (idempotency_keys) and of accounts (account_idempotency_keys) deleted (T-358). */
  readonly idempotencyKeys: number;
  readonly accountIdempotencyKeys: number;
  /** Ended sessions, refresh tokens, password reset tokens, pairing codes and e-mail codes deleted, all tables (T-329). */
  readonly accountTokens: number;
  /** Audit entries older than the retention deleted (T-329). */
  readonly auditLog: number;
  /** Addresses companies were created from (org_signups) deleted 90 days after the creation (T-461). */
  readonly orgSignups: number;
  /** Steps that threw (logged; tried again on a later pass). */
  readonly failed: number;
}

type Counters = { -readonly [K in keyof JanitorReport]: JanitorReport[K] };

const positive = (name: string, value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number => {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new RangeError(`janitor option ${name} out of range`);
  return v;
};

/** A ceiling of the steps of one budgeted task (rounds, the incident walks) in one tick, whatever the clock says: 1000 x 500 rows. */
const MAX_BUDGET_STEPS = 1_000;
/**
 * Archived environments remembered as purged (T-330), about 100 bytes each. When full, no further one is added (an eviction would make
 * a pass over more environments than this forget each one just before it comes round again): only those beyond the bound are visited
 * on every pass, as before T-330, never a purge missed.
 */
export const MAX_PURGED_ENVS = 100_000;

const ClockRow = z.object({ now_at: z.date() });
const CompanyRow = z.object({ id: z.guid() });
const EnvRow = z.object({ org_id: z.guid(), id: z.guid(), archived_at: z.date() });

/** The walks over incidents that keep a cursor per company (T-330). */
type Walk = 'orphans' | 'max_open';

export class Janitor {
  readonly #db: JanitorDatabases;
  readonly #logger: Logger;
  readonly #params: JanitorParams;
  readonly #tickMs: number;
  readonly #rows: number;
  readonly #steps: number;
  readonly #companiesPerTick: number;
  readonly #environmentsPerTick: number;
  readonly #budgetMs: number;
  readonly #clock: () => number;
  readonly #newId: () => string;
  /** When the budget of the running tick ends (by #clock); +Infinity outside a tick. */
  #deadline = Number.POSITIVE_INFINITY;
  #companyCursor: string | null = null;
  #envCursor: { orgId: string; id: string } | null = null;
  /**
   * The walks over the incidents of a company that a spent budget or a stop cut after a full page (T-330): `walk:orgId` -> the last
   * incident read. The next visit of the company goes on after it; a short page ends the walk and drops the entry, so only companies
   * with more candidates than one visit reads are held here.
   */
  readonly #walks = new Map<string, string>();
  /**
   * Archived environments whose purge finished (T-330): `orgId/id` -> the archived_at it was done for. They stay listed (the row is
   * kept), and are skipped while archived_at is the same; archived again after a restore, they are purged again. Lives as long as the
   * process (a restart visits each once more), at most MAX_PURGED_ENVS entries. An entry of an environment restored for good, or of a
   * deleted company, stays until the restart.
   */
  readonly #purged = new Map<string, number>();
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
    this.#budgetMs = positive('budgetMs', options.budgetMs, 30_000);
    this.#clock = options.clock ?? (() => performance.now());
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
      overAgeClosed: 0,
      rounds: 0,
      heartbeatRuns: 0,
      ackTokens: 0,
      invites: 0,
      secretValues: 0,
      deploys: 0,
      idempotencyKeys: 0,
      accountIdempotencyKeys: 0,
      accountTokens: 0,
      auditLog: 0,
      orgSignups: 0,
      failed: 0,
    };
    const now = await this.#db.system(async (query) => ClockRow.parse((await query(CLOCK_SQL))[0]).now_at.getTime());
    const p = this.#params;
    const roundsCutoff = new Date(now - p.roundsRetentionMs);
    const runsCutoff = new Date(now - p.heartbeatRunsRetentionMs);
    const tokensCutoff = new Date(now - p.endedTokensRetentionMs);
    const envCutoff = new Date(now - p.archivedEnvPurgeAfterMs);
    const keysCutoff = new Date(now - p.idempotencyKeysGraceMs);
    const auditCutoff = new Date(now - p.auditLogRetentionMs);

    // Companies page by page after the cursor until the budget is spent, a stop is asked for, or a short page ends the pass. The cursor
    // moves to each company as it is visited: a spent budget or a stop leaves it at the last one, so the next tick goes on after it and
    // no company of a page is skipped (T-260). A pass never wraps around within one tick.
    this.#deadline = this.#clock() + this.#budgetMs;
    let passEnded = false;
    while (!passEnded && !this.#stopRequested && (c.companies === 0 || this.#within())) {
      const companies = await this.#db.system(async (query) =>
        (await query(COMPANIES_SQL, [this.#companyCursor, this.#companiesPerTick])).map((row) => CompanyRow.parse(row).id),
      );
      let visitedAll = true;
      for (const orgId of companies) {
        if (this.#stopRequested || (c.companies > 0 && !this.#within())) {
          visitedAll = false;
          break;
        }
        await this.#company(c, orgId, p, { roundsCutoff, runsCutoff, tokensCutoff, auditCutoff });
        // A stop that came while the company ran may have cut its tasks: the cursor stays before it, and the next start takes it again
        // (every step is idempotent), also when it was the last company of a short page (T-330).
        if (this.#stopRequested) {
          visitedAll = false;
          break;
        }
        this.#companyCursor = orgId;
      }
      if (visitedAll && companies.length < this.#companiesPerTick) {
        this.#companyCursor = null;
        passEnded = true;
      }
    }
    this.#deadline = Number.POSITIVE_INFINITY;

    // A stop asked for while the companies ran: the archived environments wait for the next start (the stop budget, worker.ts).
    if (this.#stopRequested) {
      if (c.failed > 0 || c.orphansClosed > 0 || c.overAgeClosed > 0) this.#logger.info('janitor.tick', { ...c });
      return c;
    }
    const after = this.#envCursor;
    const envs = await this.#db.system(async (query) =>
      (await query(ARCHIVED_ENVS_SQL, [envCutoff, after?.orgId ?? null, after?.id ?? null, this.#environmentsPerTick])).map((row) => {
        const env = EnvRow.parse(row);
        return { orgId: env.org_id, id: env.id, archivedAt: env.archived_at.getTime() };
      }),
    );
    const last = envs.at(-1);
    this.#envCursor = envs.length < this.#environmentsPerTick || last === undefined ? null : { orgId: last.orgId, id: last.id };
    for (const env of envs) {
      if (this.#stopRequested) break;
      const key = `${env.orgId}/${env.id}`;
      // Purged already (T-330): no transaction of its own on every pass.
      if (this.#purged.get(key) === env.archivedAt) continue;
      c.environments += 1;
      let done = false;
      await this.#repeat(
        c,
        env.orgId,
        'archived_env',
        (query) => purgeArchivedEnvStep(query, env.orgId, env.id, envCutoff, this.#rows, this.#newId),
        (step) => {
          // null: not archived that long any more, or a restore holds it; looked at again on the next pass
          if (step === null) return false;
          c.secretValues += step.secretValues;
          c.deploys += step.deploys;
          // Remembered only when a read without a lock found no value left (T-330 review): a short page of SKIP LOCKED is no proof, a
          // value held by a transaction that may roll back (the API deleting its secret) would otherwise outlive the purge.
          done = step.empty;
          return step.full;
        },
        { envId: env.id },
      );
      if (done) this.#rememberPurged(key, env.archivedAt);
    }
    await this.#system(c, 'idempotency_keys', 'idempotencyKeys', (query) => pruneIdempotencyKeys(query, keysCutoff, this.#rows));
    await this.#system(c, 'account_idempotency_keys', 'accountIdempotencyKeys', (query) =>
      pruneAccountIdempotencyKeys(query, keysCutoff, this.#rows),
    );
    for (const table of ACCOUNT_TOKEN_TABLES) {
      await this.#system(c, table.task, 'accountTokens', (query) => pruneAccountTokens(query, table, tokensCutoff, this.#rows));
    }
    // T-461: the 90 days are the database's (its function and its trigger), not a parameter of the janitor.
    await this.#system(c, 'org_signups', 'orgSignups', (query) => deleteExpiredSignups({ query }, this.#rows));
    if (c.failed > 0 || c.orphansClosed > 0 || c.overAgeClosed > 0 || c.secretValues > 0 || c.deploys > 0) this.#logger.info('janitor.tick', { ...c });
    return c;
  }

  /**
   * A delete of dozor_system (T-358, T-329), each statement its own transaction, repeated while it comes back full, at most `stepsPerTask`
   * times and never after a stop. Across companies, or (`orgId`) one company that every statement names. A throw is logged and counted
   * and ends the task for this tick.
   */
  async #system(
    c: Counters,
    task: Task,
    field: 'idempotencyKeys' | 'accountIdempotencyKeys' | 'accountTokens' | 'auditLog' | 'orgSignups',
    step: (query: Query) => Promise<number>,
    orgId?: string,
  ): Promise<void> {
    for (let i = 0; i < this.#steps && !this.#stopRequested; i += 1) {
      let n: number;
      try {
        n = await this.#db.system(step);
      } catch (error) {
        c.failed += 1;
        this.#logger.error('janitor.step_failed', error, orgId === undefined ? { task } : { orgId, task });
        return;
      }
      c[field] += n;
      if (n !== this.#rows) return;
    }
  }

  /** The lifecycle rules of the company in this transaction; unusable documents logged by part and field (never content). */
  async #lifecycle(query: Query, orgId: string, p: JanitorParams): Promise<CompanyLifecycle> {
    const lifecycle = await companyLifecycle(query, orgId, p.orphanCloseDays);
    for (const problem of lifecycle.problems) this.#logger.warn('janitor.alert_rules_unusable', { orgId, ...problem });
    return lifecycle;
  }

  #rememberPurged(key: string, archivedAt: number): void {
    if (this.#purged.has(key) || this.#purged.size < MAX_PURGED_ENVS) this.#purged.set(key, archivedAt);
  }

  /**
   * One step of a walk over the incidents of a company (T-330): after the incident its last full page ended with, from this or an
   * earlier visit. A full page goes on (past `stepsPerTask` while the budget lasts), so rows core refuses to read never hide the ones
   * after them; a short page ends the walk, and the next visit starts from the first incident again.
   */
  #walkStep(walk: Walk, orgId: string, step: OrphanPage): boolean {
    const key = `${walk}:${orgId}`;
    if (step.read === this.#rows && step.lastId !== null) {
      this.#walks.set(key, step.lastId);
      return true;
    }
    this.#walks.delete(key);
    return false;
  }

  #within(): boolean {
    return this.#clock() < this.#deadline;
  }

  /** Every task of one company, each step its own transaction. */
  async #company(
    c: Counters,
    orgId: string,
    p: JanitorParams,
    cutoffs: { readonly roundsCutoff: Date; readonly runsCutoff: Date; readonly tokensCutoff: Date; readonly auditCutoff: Date },
  ): Promise<void> {
    const { roundsCutoff, runsCutoff, tokensCutoff, auditCutoff } = cutoffs;
    c.companies += 1;
    // The lifecycle rules of the company, read once per company and tick (in the first step that needs them, its transaction) and kept
    // for the orphans and the age steps: a change of the rules applies from the next tick.
    let lifecycle: CompanyLifecycle | null = null;
    const lifecycleOf = async (query: Query): Promise<CompanyLifecycle> => (lifecycle ??= await this.#lifecycle(query, orgId, p));
    await this.#repeat(
      c,
      orgId,
      'orphans',
      async (query) => {
        const at = ClockRow.parse((await query(CLOCK_SQL))[0]).now_at.getTime();
        const rules = await lifecycleOf(query);
        return closeOrphanPage(query, orgId, {
          at,
          orphanDays: rules.fallback.orphanDays,
          envDays: new Map([...rules.byEnv].map(([env, l]) => [env, l.orphanDays])),
          ackOnResolve: p.ackOnResolve,
          limit: this.#rows,
          newId: this.#newId,
          realtime: this.#logger,
          after: this.#walks.get(`orphans:${orgId}`) ?? null,
        });
      },
      (step) => {
        c.orphansClosed += step.closed;
        c.orphansCorrupt += step.corruptIds.length;
        if (step.corruptIds.length > 0) this.#logger.warn('janitor.orphan_corrupt', { orgId, incidentIds: step.corruptIds });
        return this.#walkStep('orphans', orgId, step);
      },
      {},
      true,
    );
    await this.#repeat(
      c,
      orgId,
      'max_open',
      async (query) => {
        const at = ClockRow.parse((await query(CLOCK_SQL))[0]).now_at.getTime();
        const rules = await lifecycleOf(query);
        return closeOverAgePage(query, orgId, {
          at,
          maxOpenDays: rules.fallback.maxOpenDays,
          envMaxOpenDays: new Map([...rules.byEnv].map(([env, l]) => [env, l.maxOpenDays])),
          ackOnResolve: p.ackOnResolve,
          limit: this.#rows,
          newId: this.#newId,
          realtime: this.#logger,
          after: this.#walks.get(`max_open:${orgId}`) ?? null,
        });
      },
      (step) => {
        c.overAgeClosed += step.closed;
        c.orphansCorrupt += step.corruptIds.length;
        if (step.corruptIds.length > 0) this.#logger.warn('janitor.orphan_corrupt', { orgId, incidentIds: step.corruptIds });
        return this.#walkStep('max_open', orgId, step);
      },
      {},
      true,
    );
    await this.#prune(c, orgId, 'rounds', 'rounds', (query) => pruneRounds(query, orgId, roundsCutoff, p.keepNewestRounds, this.#rows));
    await this.#prune(c, orgId, 'heartbeat_runs', 'heartbeatRuns', (query) => pruneHeartbeatRuns(query, orgId, runsCutoff, this.#rows));
    await this.#prune(c, orgId, 'ack_tokens', 'ackTokens', (query) => pruneAckTokens(query, orgId, tokensCutoff, this.#rows));
    await this.#prune(c, orgId, 'invites', 'invites', (query) => pruneInvites(query, orgId, tokensCutoff, this.#rows));
    // T-329: as dozor_system (dozor_app may not delete an audit entry), one company at a time along its index (audit_log_at_idx).
    if (this.#stopRequested) return;
    await this.#system(c, 'audit_log', 'auditLog', (query) => pruneAuditLog(query, orgId, auditCutoff, this.#rows), orgId);
  }

  /**
   * A delete step repeated while it comes back full; the count goes to `field`. `rounds` (T-260, review m2) goes on past `stepsPerTask`
   * while the budget of the tick lasts: a company with many check environments writes more rounds per pass than ten steps delete.
   */
  #prune(
    c: Counters,
    orgId: string,
    task: Task,
    field: 'rounds' | 'heartbeatRuns' | 'ackTokens' | 'invites',
    step: (query: Query) => Promise<number>,
  ): Promise<void> {
    return this.#repeat(
      c,
      orgId,
      task,
      step,
      (n) => {
        c[field] += n;
        return n === this.#rows;
      },
      {},
      task === 'rounds',
    );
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
    whileBudget = false,
  ): Promise<void> {
    for (let i = 0; (i < this.#steps || (whileBudget && i < MAX_BUDGET_STEPS && this.#within())) && !this.#stopRequested; i += 1) {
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
