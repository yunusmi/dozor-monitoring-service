// The walk over the companies of every scheduled-send job (digest, shift reminder, SLO burn), the same as the maintenance sweep of the
// status pages (notifier/status/sweep.ts): dozor_system cannot read the tenant tables these jobs need (digest_settings, schedules, slos),
// so the walk lists company ids as dozor_system (orgs.id) and visits each company in its own scope as dozor_app, one transaction each.
//   - at most `orgsPerTick` companies per tick, the next tick goes on after the last company reached (the cursor);
//   - a tick starts no new company after `budgetMs` (the cursor stays there), so a slow batch never overlaps the next tick;
//   - stop() halts the pass after the current company, so a stop waits for at most one company transaction;
//   - a company that fails is logged and skipped (the others go on); the list of companies failing fails the tick.
import { performance } from 'node:perf_hooks';
import type { Logger } from '../../logger.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Query, SystemRunner, TenantRunner } from '../core/rows.ts';
import { WALK_BUDGET_MS, WALK_ORGS, WALK_TICK_MS } from './params.ts';

export interface WalkOptions {
  readonly system: SystemRunner;
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly tickMs?: number;
  readonly orgsPerTick?: number;
  readonly budgetMs?: number;
  /** The monotonic clock of the budget (tests); performance.now by default. Never used for a decision about a send. */
  readonly elapsed?: () => number;
}

/** What a visit of one company did; summed over a tick. */
export type Counts = Readonly<Record<string, number>>;

export type Visit = (query: Query, orgId: string) => Promise<Counts>;

export interface WalkReport {
  readonly orgs: number;
  readonly failed: number;
  /** The sums of the counts of the visits. */
  readonly counts: Counts;
  /** False when the budget or a stop ended the tick before the batch did. */
  readonly complete: boolean;
}

const FIRST = '00000000-0000-0000-0000-000000000000';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const positive = (n: number): boolean => Number.isSafeInteger(n) && n >= 1;

export class CompanyWalk {
  readonly #name: string;
  readonly #o: WalkOptions;
  readonly #visit: Visit;
  #cursor = FIRST;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  // Set by stop() only (a tick called directly before start() still runs): the pass ends after the current company.
  #halted = false;

  /** `name` prefixes the log events (`<name>.visit_failed`, `<name>.tick_failed`). */
  constructor(name: string, options: WalkOptions, visit: Visit) {
    if (!/^[a-z][a-z_]{0,31}$/.test(name)) throw new RangeError('a walk needs a short lower-case name');
    if (![options.tickMs ?? WALK_TICK_MS, options.orgsPerTick ?? WALK_ORGS, options.budgetMs ?? WALK_BUDGET_MS].every(positive)) {
      throw new RangeError('the walk needs positive whole numbers');
    }
    this.#name = name;
    this.#o = options;
    this.#visit = visit;
  }

  start(): void {
    this.#stopped = false;
    this.#halted = false;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#halted = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** One pass over the next companies. */
  async tick(): Promise<WalkReport> {
    const { logger } = this.#o;
    const batch = this.#o.orgsPerTick ?? WALK_ORGS;
    const budget = this.#o.budgetMs ?? WALK_BUDGET_MS;
    const elapsed = this.#o.elapsed ?? (() => performance.now());
    const started = elapsed();
    const rows = await this.#o.system.system(({ query }) => query('SELECT id FROM orgs WHERE id > $1 ORDER BY id LIMIT $2', [this.#cursor, batch]), {
      timeoutMs: SCOPE_TIMEOUT_MS,
    });
    const orgs = rows.map((row) => row['id']).filter(isId);
    if (orgs.length !== rows.length) throw new Error('a company id cannot be read');
    // Fewer than a batch: the end of the list, the next pass starts again at the beginning.
    const end = rows.length < batch ? FIRST : (orgs.at(-1) ?? FIRST);
    const counts: Record<string, number> = {};
    let failed = 0;
    let visited = 0;
    let complete = true;
    for (const orgId of orgs) {
      // A stop, or the budget spent (at least one company per tick, so a slow company cannot stall the walk).
      if (this.#halted || (visited > 0 && elapsed() - started >= budget)) {
        complete = false;
        break;
      }
      visited += 1;
      try {
        const done = await this.#o.app.tenant(orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#visit(query, orgId));
        for (const [key, n] of Object.entries(done)) counts[key] = (counts[key] ?? 0) + n;
      } catch (error) {
        failed += 1;
        logger.error(`${this.#name}.visit_failed`, error, { orgId });
      }
    }
    // An unfinished batch goes on after the last company reached; a finished one after the batch.
    this.#cursor = complete ? end : (orgs[visited - 1] ?? this.#cursor);
    return { orgs: visited, failed, counts, complete };
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error(`${this.#name}.tick_failed`, error))
        .finally(() => {
          this.#running = null;
          this.#schedule(this.#o.tickMs ?? WALK_TICK_MS);
        });
    }, delayMs);
  }
}
