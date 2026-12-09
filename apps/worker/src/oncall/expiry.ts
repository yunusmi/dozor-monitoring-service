// The swap expiry sweep (T-260, former T-262; BUSINESS_LOGIC 5 "Обмен сменой"). A pending swap request whose shift has started can never
// be accepted (core acceptSwap); core expireSwapRequests turns it into `expired` and tells the person who asked (oncall.swap.expired).
// In the scope of one company (dozor_app), one transaction:
//   1. the pending requests whose start is before now (clock of the database) are locked, FOR NO KEY UPDATE SKIP LOCKED;
//   2. core decides which of them expire (the same rule as the API's accept: startsAt < now; a request starting exactly now is not
//      expired yet, it may still be accepted);
//   3. each is written `expired` with decided_at = now, only while it is still pending (the API's accept is conditional the same way);
//   4. one outbox row (kind notify, source oncall_swap, event oncall.swap.expired) per request actually written, in the same transaction.
// Two sweeps (two workers) never expire one request twice: the second skips the locked rows, and a row it finds later is no longer
// pending. An accept of the API racing the sweep: whichever writes first wins, the other changes nothing (both UPDATEs need pending).
// No audit row: like the janitor, the worker has no audit source of its own (audit_log.source, Q-62 item 5); the request keeps its
// status and decided_at.
// Companies come from dozor_system (orgs.id), page by page; a tick visits them after a cursor until its time budget is spent, so a
// pass over many companies takes more ticks instead of longer ones. stop() ends the pass after the current company (as the status sweep, T-271).
import { performance } from 'node:perf_hooks';
import { expireSwapRequests, type SwapRequest } from '@dozor/core/oncall';
import type { Logger } from '../logger.ts';
import { SCOPE_TIMEOUT_MS } from '../notifier/core/params.ts';
import { type OncallSwap, OncallSwapSchema } from '../notifier/core/payload.ts';
import { databaseNow, type Query, type SystemRunner, type TenantRunner } from '../notifier/core/rows.ts';
import { SWAP_EXPIRY_BUDGET_MS, SWAP_EXPIRY_ORGS, SWAP_EXPIRY_ROWS, SWAP_EXPIRY_TICK_MS } from './params.ts';

export interface SwapExpiryOptions {
  readonly system: SystemRunner;
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly tickMs?: number;
  readonly orgsPerTick?: number;
  readonly requestsPerStatement?: number;
  readonly budgetMs?: number;
  /** A monotonic clock of the process for the budget (tests). Default performance.now. */
  readonly clock?: () => number;
}

export interface SwapExpiryReport {
  readonly orgs: number;
  readonly expired: number;
  readonly notices: number;
  readonly failed: number;
}

/** What one statement of one company did: requests read (locked), expired (written) and notices written. */
export interface ExpiryStep {
  readonly read: number;
  readonly expired: number;
  readonly notices: number;
}

const FIRST = '00000000-0000-0000-0000-000000000000';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const instant = (value: unknown): number | null => (value instanceof Date && Number.isSafeInteger(value.getTime()) ? value.getTime() : null);

export const DUE_SQL = `SELECT id, schedule_id, from_user_id, to_user_id, starts_at, ends_at, created_at FROM swap_requests
  WHERE org_id = $1 AND status = 'pending' AND starts_at < $2
  ORDER BY starts_at, id
  LIMIT $3
  FOR NO KEY UPDATE SKIP LOCKED`;

export const EXPIRE_SQL = `UPDATE swap_requests SET status = 'expired', decided_at = $3
  WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND status = 'pending'
  RETURNING id`;

/** A locked row as core reads it. The columns are NOT NULL uuid and timestamptz: anything else is a defect, never guessed at. */
function requestOf(row: Readonly<Record<string, unknown>>): SwapRequest {
  const [id, scheduleId, fromUserId, toUserId] = [row['id'], row['schedule_id'], row['from_user_id'], row['to_user_id']];
  const [startsAt, endsAt, createdAt] = [instant(row['starts_at']), instant(row['ends_at']), instant(row['created_at'])];
  if (!isId(id) || !isId(scheduleId) || !isId(fromUserId) || !isId(toUserId) || startsAt === null || endsAt === null || createdAt === null) {
    throw new Error('a swap request row cannot be read');
  }
  return { id, scheduleId, fromUserId, toUserId, startsAt, endsAt, createdAt, status: 'pending' };
}

/**
 * One statement of the sweep in the scope (transaction) of one company. A request whose notice the payload schema refuses (the
 * database does not forbid a swap with oneself) is still expired, without a notice, and logged with its id only: one bad row never
 * rolls back the expiry of the others (T-260 review m1).
 */
export async function expireDue(query: Query, orgId: string, limit: number, logger: Pick<Logger, 'warn'>): Promise<ExpiryStep> {
  const now = await databaseNow(query);
  const rows = await query(DUE_SQL, [orgId, new Date(now), limit]);
  const { expired, notify } = expireSwapRequests(rows.map(requestOf), now);
  if (expired.length === 0) return { read: rows.length, expired: 0, notices: 0 };
  const written = await query(EXPIRE_SQL, [orgId, expired.map((r) => r.id), new Date(now)]);
  const ids = new Set(written.map((row) => String(row['id'])));
  const notices: OncallSwap[] = [];
  for (const n of notify) {
    if (!ids.has(n.params.requestId)) continue;
    const parsed = OncallSwapSchema.safeParse({ v: 1, source: 'oncall_swap', event: n.key, userId: n.userId, ...n.params });
    if (parsed.success) notices.push(parsed.data);
    else logger.warn('oncall.swap_notice_invalid', { orgId, requestId: n.params.requestId });
  }
  if (notices.length > 0) {
    // Every insert that references orgs takes FOR KEY SHARE on the row (backend rules).
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    for (const payload of notices) {
      await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [orgId, JSON.stringify(payload)]);
    }
  }
  return { read: rows.length, expired: ids.size, notices: notices.length };
}

const whole = (name: string, value: number | undefined, fallback: number): number => {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`swap expiry option ${name} must be a positive whole number`);
  return v;
};

export class SwapExpirySweep {
  readonly #o: SwapExpiryOptions;
  readonly #tickMs: number;
  readonly #orgs: number;
  readonly #rows: number;
  readonly #budgetMs: number;
  readonly #clock: () => number;
  #cursor = FIRST;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  // Set by stop() only (a tick called directly before start() still runs): the pass ends after the current company, so a stop waits
  // for at most one company transaction (main.ts stop budget).
  #halted = false;

  constructor(options: SwapExpiryOptions) {
    this.#tickMs = whole('tickMs', options.tickMs, SWAP_EXPIRY_TICK_MS);
    this.#orgs = whole('orgsPerTick', options.orgsPerTick, SWAP_EXPIRY_ORGS);
    this.#rows = whole('requestsPerStatement', options.requestsPerStatement, SWAP_EXPIRY_ROWS);
    this.#budgetMs = whole('budgetMs', options.budgetMs, SWAP_EXPIRY_BUDGET_MS);
    this.#clock = options.clock ?? (() => performance.now());
    this.#o = options;
  }

  start(): void {
    if (!this.#stopped) return;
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

  /**
   * One pass over the next companies until the budget is spent (the first company is always visited, so a pass always moves on). A
   * company that fails is logged and skipped; the list of companies failing throws.
   */
  async tick(): Promise<SwapExpiryReport> {
    const { logger } = this.#o;
    const started = this.#clock();
    const within = (): boolean => !this.#halted && this.#clock() - started < this.#budgetMs;
    let visited = 0;
    let expired = 0;
    let notices = 0;
    let failed = 0;
    // Pages of companies after the cursor while the budget lasts (T-260 review m5, as the janitor). The cursor moves to each company as
    // it is visited, so a spent budget or a stop leaves it at the last one; a short page ends the pass (the next tick starts again at the
    // beginning). A pass never wraps around within one tick.
    let passEnded = false;
    while (!passEnded && !this.#halted && (visited === 0 || within())) {
      const rows = await this.#o.system.system(({ query }) => query('SELECT id FROM orgs WHERE id > $1 ORDER BY id LIMIT $2', [this.#cursor, this.#orgs]), {
        timeoutMs: SCOPE_TIMEOUT_MS,
      });
      const orgs = rows.map((row) => row['id']).filter(isId);
      // orgs.id is a NOT NULL uuid: anything else is a defect, never skipped (a page that cannot move the cursor would never end).
      if (orgs.length !== rows.length) throw new Error('an orgs row cannot be read');
      let visitedAll = true;
      for (const orgId of orgs) {
        if (this.#halted || (visited > 0 && !within())) {
          visitedAll = false;
          break;
        }
        visited += 1;
        try {
          // A full page of requests is followed by another while the budget lasts; what is left waits for the next pass.
          for (;;) {
            const step = await this.#o.app.tenant(orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => expireDue(query, orgId, this.#rows, logger));
            expired += step.expired;
            notices += step.notices;
            if (step.read < this.#rows || step.expired === 0 || !within()) break;
          }
        } catch (error) {
          failed += 1;
          logger.error('oncall.swap_expiry_failed', error, { orgId });
        }
        this.#cursor = orgId;
      }
      if (visitedAll && rows.length < this.#orgs) {
        this.#cursor = FIRST;
        passEnded = true;
      }
    }
    if (expired > 0 || failed > 0) logger.info('oncall.swaps_expired', { orgs: visited, expired, notices, failed });
    return { orgs: visited, expired, notices, failed };
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('oncall.swap_expiry_tick_failed', error))
        .finally(() => {
          this.#running = null;
          this.#schedule(this.#tickMs);
        });
    }, delayMs);
  }
}
