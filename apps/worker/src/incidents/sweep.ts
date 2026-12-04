// The round sweep: a round whose location stays silent is decided at its deadline (core quorum.ts: "when a location stays silent, a
// timer at deadlineAt does"). The timer is the row itself: dozor_system finds undecided rounds past their deadline in all companies
// (it may read only their keys), and each check is then settled in the scope of its company as dozor_app, under the same due-row lock
// as the result writer. Several instances may sweep the same check: the lock, the compare-and-set of the cursor and the verdict that is
// written once make the second one find nothing to do. No leader, no lease.
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import type { Logger } from '../logger.ts';
import { retryOnConflict } from './conflict.ts';
import type { EngineReport, IncidentEngine } from './engine.ts';
import { lockCheckDue } from './store.ts';

export interface SweepOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly engine: IncidentEngine;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly tickMs?: number;
  /** Checks settled per tick at most. */
  readonly batchSize?: number;
  readonly scopeTimeoutMs?: number;
}

const DUE_SQL = `SELECT org_id, check_id, env_id FROM check_rounds WHERE verdict IS NULL AND deadline_at <= $1
  GROUP BY org_id, check_id, env_id ORDER BY min(deadline_at) LIMIT $2`;

export class RoundSweeper {
  readonly #o: SweepOptions;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #stopped = false;

  constructor(options: SweepOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    this.#stopped = false;
    this.#schedule();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** One pass; returns how many checks were settled. A failure of one check is logged and does not stop the others. */
  async tick(): Promise<number> {
    const now = this.#now();
    const timeoutMs = this.#o.scopeTimeoutMs ?? 10_000;
    const due = await this.#o.system.system(async ({ query }) => query(DUE_SQL, [new Date(now), this.#o.batchSize ?? 100]), {
      timeoutMs,
    });
    let settled = 0;
    for (const row of due) {
      if (this.#stopped) break;
      const orgId = String(row['org_id']);
      const checkId = String(row['check_id']);
      const envId = String(row['env_id']);
      try {
        const report = await retryOnConflict(() =>
          this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }): Promise<EngineReport | null> => {
            if (!(await lockCheckDue(query, orgId, checkId))) return null;
            return this.#o.engine.settle({ query, orgId }, checkId, envId, this.#now());
          }),
        );
        // A check whose due row is gone (deleted meanwhile) was not settled.
        if (report !== null) settled += 1;
      } catch (error) {
        this.#o.logger.error('incident.engine_gave_up', error, { checkId, envId });
      }
    }
    return settled;
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#running = this.tick().then(
        () => undefined,
        (error: unknown) => this.#o.logger.error('incident.sweep_tick_failed', error),
      );
      void this.#running.finally(() => {
        this.#running = null;
        this.#schedule();
      });
    }, this.#o.tickMs ?? 5_000);
  }
}
