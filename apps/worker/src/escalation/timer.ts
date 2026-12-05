// The escalation timer (core escalation.ts item 7: a sweep over escalate_at <= now is the only thing that must run). The timer is the
// row: dozor_system finds due incidents of all companies (it may read only org_id, id, status and escalate_at), and each one is then
// decided in the scope of its company as dozor_app (escalator.ts). Several instances may sweep at once: the row lock with SKIP LOCKED,
// the conditional UPDATE and the step index make a second one find nothing to do. No leader, no lease, no delayed broker message: a
// restarted worker finds every due timer in the table, and a timer that came due while no worker ran pages ONE step (core waits for
// last_step_at + the wait before the next one), never a burst of the levels that were missed.
import type { AppDatabase, Row, SystemDatabase } from '@dozor/database/client';
import { retryOnConflict } from '../incidents/conflict.ts';
import type { Logger } from '../logger.ts';
import type { Escalator, FireOutcome } from './escalator.ts';

export interface TimerOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly escalator: Pick<Escalator, 'fire'>;
  readonly logger: Logger;
  readonly now?: () => number;
  /** Pause between two passes (default 5 s). */
  readonly tickMs?: number;
  /** Due incidents read per page (default 100). */
  readonly pageSize?: number;
  /** Incidents decided in one pass at most (default 1000); the rest waits for the next pass. */
  readonly maxPerTick?: number;
  /** Pages read in one pass at most (default 20), whatever was decided on them. */
  readonly maxPages?: number;
  /**
   * An incident whose timer could not be decided (a broken row or copy, a conflict that did not settle, an error) is left alone by this
   * process for this long (default 60 s): it stays due, it is reported once per pause, not on every pass. The page query leaves it
   * out, so any number of held incidents never takes the place of a healthy timer.
   */
  readonly retryAfterMs?: number;
  /** How many incidents are held at most (default 10,000, see MAX_HELD); over it the oldest is forgotten and a warning is logged. */
  readonly maxHeld?: number;
  readonly scopeTimeoutMs?: number;
}

/** What one pass did, by outcome (logs and tests). */
export interface TickReport {
  /** Decisions run (each in its own transaction). */
  readonly fired: number;
  readonly sent: number;
  /** Of those fired: the row was held by another transaction or gone. */
  readonly skipped: number;
  readonly failed: number;
}

// Due timers in the order they came due; the cursor (escalate_at, id) pages past the ones a pass leaves behind. The cursor is the text
// of escalate_at, so a value with microseconds (written by SQL) is not cut to the milliseconds of a Date and found again by the next
// page. $3: the keys "org_id/id" this process holds back.
const DUE = `SELECT org_id, id, escalate_at::text AS cursor_at FROM incidents WHERE escalate_at <= $1 AND status <> 'resolved'
  AND (org_id::text || '/' || id::text) <> ALL ($3::text[])`;
const FIRST_PAGE = `${DUE} ORDER BY escalate_at, id LIMIT $2`;
const NEXT_PAGE = `${DUE} AND (escalate_at, id) > ($4::timestamptz, $5::uuid) ORDER BY escalate_at, id LIMIT $2`;

/**
 * At most this many incidents are remembered as left alone (default of `maxHeld`); the oldest is forgotten first. Held incidents are
 * those whose timer cannot be decided (invalid), acknowledged ones whose column was left set, and failed ones. They stay due with an
 * old escalate_at, so they lead every page. Every held key (about 73 characters, "org_id/id") goes into the parameter of every page
 * query: 10,000 keys are about 730 KB, 10 times the default maxPerTick. Above this many held incidents at once (across all
 * companies) the forgotten ones come back on the next tick and are decided again; that is reported (`escalation.held_overflow`, once
 * per pass) and such a re-decision of an idle incident does not spend the budget of the pass (see tick), so healthy timers are not
 * starved. A forgotten key never loses a timer.
 * The bound of that idle work: one pass reads at most maxPages x pageSize rows (defaults 20 x 100), so at most 2,000 forgotten
 * incidents are decided again per pass; whatever is more waits for the next pass.
 */
const MAX_HELD = 10_000;

export class EscalationTimer {
  readonly #o: TimerOptions;
  readonly #now: () => number;
  /** incident key -> until when this process leaves it alone. */
  readonly #held = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  /** True between start() and stop(): there is exactly one loop, whatever start() is called again. */
  #active = false;
  /** Set by stop(): a pass in progress ends after the incident it is deciding. */
  #halted = false;
  /** Held keys forgotten in the pass in progress (over maxHeld). */
  #evicted = 0;

  constructor(options: TimerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  /** Starts the loop once. A second start, or a start while the last pass after a stop still runs, never makes a second loop. */
  start(): void {
    if (this.#active) return;
    this.#active = true;
    this.#halted = false;
    // A pass still running (after a stop) schedules the next one when it ends.
    if (this.#running === null) this.#schedule();
  }

  async stop(): Promise<void> {
    this.#active = false;
    this.#halted = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** One pass over the due timers. The failure of one incident is logged and does not stop the others. */
  async tick(): Promise<TickReport> {
    const now = this.#now();
    const timeoutMs = this.#o.scopeTimeoutMs ?? 10_000;
    const pageSize = this.#o.pageSize ?? 100;
    const max = this.#o.maxPerTick ?? 1000;
    const maxPages = this.#o.maxPages ?? 20;
    for (const [key, until] of this.#held) if (until <= now) this.#held.delete(key);
    const held = [...this.#held.keys()];
    const report = { fired: 0, sent: 0, skipped: 0, failed: 0 };
    this.#evicted = 0;
    // The budget of the pass: decisions that did something or failed. An idle one (invalid, an acknowledged column left set) writes
    // nothing and only comes back because its key was forgotten: it is bounded by maxPages, never by this budget.
    let spent = 0;
    let cursor: { at: string; id: string } | null = null;
    for (let pages = 0; !this.#halted && pages < maxPages && spent < max; pages += 1) {
      const after: { at: string; id: string } | null = cursor;
      const page = await this.#o.system.system(
        async ({ query }): Promise<Row[]> =>
          after === null
            ? query(FIRST_PAGE, [new Date(now), pageSize, held])
            : query(NEXT_PAGE, [new Date(now), pageSize, held, after.at, after.id]),
        { timeoutMs },
      );
      for (const row of page) {
        if (this.#halted || spent >= max) break;
        const orgId = String(row['org_id']);
        const incidentId = String(row['id']);
        cursor = { at: String(row['cursor_at']), id: incidentId };
        const key = `${orgId}/${incidentId}`;
        try {
          const outcome = await retryOnConflict(() =>
            this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }): Promise<FireOutcome> =>
              this.#o.escalator.fire({ query, orgId }, incidentId, this.#now()),
            ),
          );
          report.fired += 1;
          if (outcome.kind === 'sent') report.sent += 1;
          if (outcome.kind === 'skipped') report.skipped += 1;
          // Still due and nothing written (a broken row or copy, reported by the escalator; an acknowledged incident whose column was
          // left set): decided again only after the pause, and it does not spend the budget of the pass.
          if (outcome.kind === 'invalid' || (outcome.kind === 'unchanged' && outcome.reason === 'acknowledged')) this.#hold(key, now);
          else spent += 1;
        } catch (error) {
          report.failed += 1;
          spent += 1;
          this.#hold(key, now);
          this.#o.logger.error('escalation.gave_up', error, { orgId, incidentId });
        }
      }
      if (page.length < pageSize) break;
    }
    if (this.#evicted > 0) {
      this.#o.logger.warn('escalation.held_overflow', { held: this.#held.size, maxHeld: this.#o.maxHeld ?? MAX_HELD, forgotten: this.#evicted });
    }
    return report;
  }

  #hold(key: string, now: number): void {
    if (this.#held.size >= (this.#o.maxHeld ?? MAX_HELD) && !this.#held.has(key)) {
      const oldest = this.#held.keys().next();
      if (oldest.done !== true) {
        this.#held.delete(oldest.value);
        this.#evicted += 1;
      }
    }
    this.#held.set(key, now + (this.#o.retryAfterMs ?? 60_000));
  }

  #schedule(): void {
    if (!this.#active || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick().then(
        () => undefined,
        (error: unknown) => this.#o.logger.error('escalation.tick_failed', error),
      );
      void this.#running.finally(() => {
        this.#running = null;
        this.#schedule();
      });
    }, this.#o.tickMs ?? 5_000);
  }
}
