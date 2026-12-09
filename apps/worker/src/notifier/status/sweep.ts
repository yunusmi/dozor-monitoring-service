// The maintenance sweep (T-271, BUSINESS_LOGIC 7: "плановые работы рассылаются за 24 ч"). A window is mailed to the subscribers of the
// pages that show one of its services once it starts within `maintenanceLeadMs` (24 h): a window planned earlier is mailed when it
// enters the 24 h, one planned later at the next pass. The outbox cannot hold a mail for a day (its wait is at most 60 min, Q-52), so
// the sweep writes the mails when they are due, one `status_email` row per subscriber (children.ts), grouped by window and start:
//   - a window already announced at this start gets nothing more; a subscriber confirmed later still gets the mail (missing rows only);
//   - a window moved to another start is announced again (a new group); the mails of the old start are cancelled at send (mail.ts);
//   - a window that has started is never announced.
// The windows of a company are locked (NO KEY UPDATE SKIP LOCKED) while their mails are written, so two sweeps (two workers) never
// write the same rows: the second skips the locked windows and finds the rows on its next pass.
// dozor_system cannot read maintenance windows (no grant), so the sweep walks the companies (dozor_system reads orgs.id) and reads the
// windows in the scope of each company (dozor_app): SWEEP_ORGS companies per tick, the next tick goes on after the last one. A pass over
// N companies takes ceil(N / SWEEP_ORGS) ticks; a window is announced at most that long after it enters the 24 h (README, known gaps).
import type { Logger } from '../../logger.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import { databaseNow, type Query, type SystemRunner, type TenantRunner } from '../core/rows.ts';
import { writeStatusChildren } from './children.ts';
import { STATUS_MAIL_PARAMS, type StatusMailParams, SWEEP_ORGS, SWEEP_TICK_MS, SWEEP_WINDOWS } from './params.ts';
import { maintenanceGroup } from './payload.ts';

export interface MaintenanceSweepOptions {
  readonly system: SystemRunner;
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly params?: StatusMailParams;
  readonly tickMs?: number;
  readonly orgsPerTick?: number;
  readonly windowsPerOrg?: number;
}

export interface SweepReport {
  readonly orgs: number;
  readonly windows: number;
  readonly written: number;
  readonly failed: number;
}

const FIRST = '00000000-0000-0000-0000-000000000000';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const ids = (value: unknown): string[] | null => (Array.isArray(value) && value.every(isId) ? [...value] : null);

/** The windows of one company that are due, announced in its scope. Returns how many windows it looked at and rows it wrote. */
export async function announceDue(query: Query, orgId: string, params: StatusMailParams, limit: number): Promise<{ windows: number; written: number }> {
  const now = await databaseNow(query);
  const due = await query(
    `SELECT id, starts_at, service_ids::text[] AS service_ids FROM maintenance_windows
      WHERE org_id = $1 AND ends_at > $2 AND starts_at > $2 AND starts_at <= $3
      ORDER BY starts_at, id LIMIT $4
      FOR NO KEY UPDATE SKIP LOCKED`,
    [orgId, new Date(now), new Date(now + params.maintenanceLeadMs), limit],
  );
  let written = 0;
  for (const row of due) {
    const id = row['id'];
    const startsAt = row['starts_at'];
    const services = ids(row['service_ids']);
    // The columns are NOT NULL uuid and timestamptz: anything else is a defect of the database, never guessed at.
    if (!isId(id) || !(startsAt instanceof Date) || !Number.isSafeInteger(startsAt.getTime()) || services === null) {
      throw new Error('a maintenance window row cannot be read');
    }
    const startsAtMs = startsAt.getTime();
    const pages = await query(
      `SELECT page_id::text AS page_id, array_agg(id::text ORDER BY id) AS components FROM status_components
        WHERE org_id = $1 AND service_ids && $2::uuid[] GROUP BY page_id ORDER BY page_id`,
      [orgId, services],
    );
    for (const page of pages) {
      const pageId = page['page_id'];
      const components = ids(page['components']);
      if (!isId(pageId) || components === null) throw new Error('a status component row cannot be read');
      written += await writeStatusChildren(query, {
        orgId,
        parent: maintenanceGroup(id, startsAtMs),
        pageId,
        components,
        subject: { type: 'maintenance', maintenanceId: id, startsAt: startsAtMs },
      });
    }
  }
  return { windows: due.length, written };
}

export class MaintenanceSweep {
  readonly #o: MaintenanceSweepOptions;
  #cursor = FIRST;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  // Set by stop() only (a tick called directly before start() still runs): the pass ends after the current company, so a stop waits
  // for at most one company transaction, not for the whole batch (main.ts stop budget).
  #halted = false;

  constructor(options: MaintenanceSweepOptions) {
    const batch = options.orgsPerTick ?? SWEEP_ORGS;
    const windows = options.windowsPerOrg ?? SWEEP_WINDOWS;
    const lead = (options.params ?? STATUS_MAIL_PARAMS).maintenanceLeadMs;
    if (!Number.isSafeInteger(batch) || batch < 1 || !Number.isSafeInteger(windows) || windows < 1 || !Number.isSafeInteger(lead) || lead < 1) {
      throw new RangeError('the sweep needs positive whole numbers');
    }
    this.#o = options;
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

  /** One pass over the next companies. A company that fails is logged and skipped (the others go on); the database list failing throws. */
  async tick(): Promise<SweepReport> {
    const { logger } = this.#o;
    const batch = this.#o.orgsPerTick ?? SWEEP_ORGS;
    const rows = await this.#o.system.system(({ query }) => query('SELECT id FROM orgs WHERE id > $1 ORDER BY id LIMIT $2', [this.#cursor, batch]), {
      timeoutMs: SCOPE_TIMEOUT_MS,
    });
    const orgs = rows.map((row) => row['id']).filter(isId);
    // Fewer than a batch: the end of the list, the next pass starts again at the beginning.
    this.#cursor = rows.length < batch ? FIRST : (orgs.at(-1) ?? FIRST);
    const params = this.#o.params ?? STATUS_MAIL_PARAMS;
    const limit = this.#o.windowsPerOrg ?? SWEEP_WINDOWS;
    let windows = 0;
    let written = 0;
    let failed = 0;
    let visited = 0;
    for (const orgId of orgs) {
      if (this.#halted) {
        // The next pass of a restarted sweep goes on after the last company this one reached.
        this.#cursor = orgs[visited - 1] ?? this.#cursor;
        break;
      }
      visited += 1;
      try {
        const done = await this.#o.app.tenant(orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => announceDue(query, orgId, params, limit));
        windows += done.windows;
        written += done.written;
      } catch (error) {
        failed += 1;
        logger.error('status.sweep_failed', error, { orgId });
      }
    }
    if (written > 0) logger.info('status.maintenance_announced', { orgs: visited, windows, written });
    return { orgs: visited, windows, written, failed };
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('status.sweep_tick_failed', error))
        .finally(() => {
          this.#running = null;
          this.#schedule(this.#o.tickMs ?? SWEEP_TICK_MS);
        });
    }, delayMs);
  }
}
