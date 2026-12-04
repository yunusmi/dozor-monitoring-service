// Heavy reads of a company (the zip export, the audit CSV) are bounded per process: each holds a database connection and up to tens of
// MiB for seconds. One export at a time and a cooldown per company after a finished one (or one refused as too large); a few CSV exports at a time. A refusal is
// 429 rate_limited with Retry-After, never a queue (a queue would hold the connection of the request meanwhile).
import { ApiError } from '../../app/index.ts';

export type HeavyKind = 'export' | 'csv';

export interface HeavyLimits {
  /** Exports running at once in this process. */
  readonly exports: number;
  /** Audit CSV exports running at once in this process. */
  readonly csv: number;
  /** After a finished export, the same company waits this long for the next one. */
  readonly exportCooldownMs: number;
}

export const HEAVY_LIMITS: HeavyLimits = { exports: 1, csv: 2, exportCooldownMs: 5 * 60_000 };
/** Seconds a refused caller is told to wait while another heavy read runs. */
const BUSY_RETRY_S = 30;
/** Companies remembered for the cooldown; older entries are dropped first (they have expired anyway when the table is this full). */
const MAX_REMEMBERED = 10_000;

/** Injection token of the HeavyReads of the audit module. */
export const HEAVY_READS = Symbol('dozor.audit.heavy-reads');

export class HeavyReads {
  readonly #limits: HeavyLimits;
  readonly #running: Record<HeavyKind, number> = { export: 0, csv: 0 };
  /** Company id to the time its last export finished, oldest first. */
  readonly #finished = new Map<string, number>();

  constructor(limits: HeavyLimits = HEAVY_LIMITS) {
    this.#limits = limits;
  }

  /** Runs `fn` when a slot is free (and the company is out of its export cooldown); otherwise refuses at once. */
  async run<T>(kind: HeavyKind, orgId: string, now: Date, fn: () => Promise<T>): Promise<T> {
    if (kind === 'export') this.#checkCooldown(orgId, now.getTime());
    const max = kind === 'export' ? this.#limits.exports : this.#limits.csv;
    if (this.#running[kind] >= max) {
      throw new ApiError('rate_limited', 'another export is running, try again later', { headers: { 'retry-after': String(BUSY_RETRY_S) } });
    }
    this.#running[kind] += 1;
    try {
      const result = await fn();
      if (kind === 'export') this.#remember(orgId, now.getTime());
      return result;
    } catch (error) {
      // A company too large for one export did all the work of one: it waits like after a finished export.
      if (kind === 'export' && error instanceof ApiError && error.code === 'limit_reached') this.#remember(orgId, now.getTime());
      throw error;
    } finally {
      this.#running[kind] -= 1;
    }
  }

  #checkCooldown(orgId: string, now: number): void {
    const last = this.#finished.get(orgId);
    if (last === undefined) return;
    const wait = last + this.#limits.exportCooldownMs - now;
    if (wait > 0 && now >= last) {
      throw new ApiError('rate_limited', 'the company was exported a moment ago, try again later', { headers: { 'retry-after': String(Math.ceil(wait / 1000)) } });
    }
  }

  #remember(orgId: string, now: number): void {
    this.#finished.delete(orgId);
    this.#finished.set(orgId, now);
    while (this.#finished.size > MAX_REMEMBERED) {
      const oldest = this.#finished.keys().next();
      if (oldest.done === true) break;
      this.#finished.delete(oldest.value);
    }
  }
}
