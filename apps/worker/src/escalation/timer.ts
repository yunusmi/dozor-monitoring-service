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
  /**
   * An incident whose timer could not be decided (a broken row or copy, a conflict that did not settle, an error) is left alone by this
   * process for this long (default 60 s): it stays due, it is reported once per pause, not on every pass. Paging goes past it.
   */
  readonly retryAfterMs?: number;
  readonly scopeTimeoutMs?: number;
}

/** What one pass did, by outcome (logs and tests). */
export interface TickReport {
  readonly fired: number;
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Due timers in the order they came due; the cursor (escalate_at, id) pages past the ones a pass leaves behind. */
// The cursor is the text of escalate_at, so a value with microseconds (written by SQL) is not cut to the milliseconds of a Date and
// found again by the next page.
const FIRST_PAGE = `SELECT org_id, id, escalate_at::text AS cursor_at FROM incidents WHERE escalate_at <= $1 AND status <> 'resolved'
  ORDER BY escalate_at, id LIMIT $2`;
const NEXT_PAGE = `SELECT org_id, id, escalate_at::text AS cursor_at FROM incidents WHERE escalate_at <= $1 AND status <> 'resolved'
  AND (escalate_at, id) > ($3::timestamptz, $4::uuid) ORDER BY escalate_at, id LIMIT $2`;

/** At most this many incidents are remembered as left alone; the oldest is forgotten first. */
const MAX_HELD = 10_000;

export class EscalationTimer {
  readonly #o: TimerOptions;
  readonly #now: () => number;
  /** incident key -> until when this process leaves it alone. */
  readonly #held = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #stopped = false;

  constructor(options: TimerOptions) {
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

  /** One pass over the due timers. The failure of one incident is logged and does not stop the others. */
  async tick(): Promise<TickReport> {
    const now = this.#now();
    const timeoutMs = this.#o.scopeTimeoutMs ?? 10_000;
    const pageSize = this.#o.pageSize ?? 100;
    const max = this.#o.maxPerTick ?? 1000;
    const report = { fired: 0, sent: 0, skipped: 0, failed: 0 };
    let cursor: { at: string; id: string } | null = null;
    while (!this.#stopped && report.fired + report.skipped + report.failed < max) {
      const after: { at: string; id: string } | null = cursor;
      const page = await this.#o.system.system(
        async ({ query }): Promise<Row[]> =>
          after === null
            ? query(FIRST_PAGE, [new Date(now), pageSize])
            : query(NEXT_PAGE, [new Date(now), pageSize, after.at, after.id]),
        { timeoutMs },
      );
      for (const row of page) {
        if (this.#stopped || report.fired + report.skipped + report.failed >= max) break;
        const orgId = String(row['org_id']);
        const incidentId = String(row['id']);
        cursor = { at: String(row['cursor_at']), id: incidentId };
        const key = `${orgId}/${incidentId}`;
        if ((this.#held.get(key) ?? Number.NEGATIVE_INFINITY) > now) {
          report.skipped += 1;
          continue;
        }
        this.#held.delete(key);
        try {
          const outcome = await retryOnConflict(() =>
            this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }): Promise<FireOutcome> =>
              this.#o.escalator.fire({ query, orgId }, incidentId, this.#now()),
            ),
          );
          report.fired += 1;
          if (outcome.kind === 'sent') report.sent += 1;
          // Still due and nothing written (a broken row or copy, reported by the escalator; an acknowledged incident whose column was
          // left set): decided again only after the pause.
          if (outcome.kind === 'invalid' || (outcome.kind === 'unchanged' && outcome.reason === 'acknowledged')) this.#hold(key, now);
        } catch (error) {
          report.failed += 1;
          this.#hold(key, now);
          this.#o.logger.error('escalation.gave_up', error, { orgId, incidentId });
        }
      }
      if (page.length < pageSize) break;
    }
    return report;
  }

  #hold(key: string, now: number): void {
    if (this.#held.size >= MAX_HELD) {
      const oldest = this.#held.keys().next();
      if (oldest.done !== true) this.#held.delete(oldest.value);
    }
    this.#held.set(key, now + (this.#o.retryAfterMs ?? 60_000));
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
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
