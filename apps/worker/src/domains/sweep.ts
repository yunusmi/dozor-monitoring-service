// The re-verification of confirmed domains (T-277, found during the T-090 review). A company that confirmed a domain and lost it kept the
// confirmation for ever: its status page held the unique verified claim on the name (status_pages_custom_domain_key) and the new owner
// got 409. This sweep looks at every confirmed domain again every `intervalMs` and releases a confirmation whose proof stayed
// definitely gone for `graceMs` (params.ts, INTERIM; decide.ts for the rules). No leader, like the other sweeps of the worker:
//  1. companies: dozor_system pages through the company ids (orgs.id is all it may read), a cursor over passes like the janitor;
//  2. company pass (one short transaction, dozor_app, RLS): page claims that no confirmed domain of the company covers any more (the API
//     revoked the row after a look that found the proof gone, or DELETE /domains/{id} removed it; both leave the page's
//     domain_verified_at) are released at once: there is no proof left to wait for. Then the confirmed rows whose last look
//     (`last_checked_at`, of the API or of this sweep) is older than the interval, oldest first, at most `looksPerCompany`;
//  3. stamp (short transaction): the row FOR NO KEY UPDATE SKIP LOCKED, judged due again under the lock, `last_checked_at` = now. A
//     second worker finds it locked or freshly stamped and leaves it; the API's cooldown counts from it as from its own looks;
//  4. look: the proof (probe.ts) with no transaction or connection held;
//  5. settle (short transaction), only for an answer (`verified`, `not_found`): the outcome is written only when the row still carries
//     the stamp of step 3 and is still confirmed (an API look meanwhile wins). A release clears `verified_at` of the row and
//     `domain_verified_at` of every page it covered that no other confirmed domain of the company covers, so the unique claim on the
//     name is free. Every change is audited (actor `system`).
// Lock order everywhere (steps 2 and 5): the company FOR KEY SHARE, the pages FOR NO KEY UPDATE in id order, then ALL domain rows of the company FOR NO KEY UPDATE in id order: the order
// of the API's verify-domain (company, page, row), which holds one row; the API's other writers of a domain row hold no page. Locking all
// rows (at most MAX_DOMAINS, 100) makes "covered by another confirmed domain" read the latest committed rows, and two settles of the same
// company cannot deadlock.
// A release pauses the cloud runs of the checks over the limits of unconfirmed domains (T-353, owner answers Q-06 (a) and Q-123, pause.ts),
// as the API does after a look that revokes; agent locations keep running, an open incident is left as it is. The API resumes them when a
// confirmation covers them again. The pause never holds up the release: the release commits marked pending (`checks_pause` in its audit
// entry), the pause runs right after it in a transaction of its own, and a pause still pending (a crash, a failure, of this sweep or of
// an API look) is done in a later pass of the company (step 2 reads them, pausePending does them).
import { uuidv7, type AppDatabase, type SystemDatabase, type TenantScope } from '@dozor/database/client';
import { z } from 'zod';
import type { Logger } from '../logger.ts';
import { API_OUTCOME_ACTIONS, type ConfirmedDomain, covers, COVERAGE, type Decision, decide, REVERIFY_ACTIONS, STREAK_ACTIONS, streakOf } from './decide.ts';
import { INTERIM_REVERIFY_PARAMS, type ReverifyParams, validParams } from './params.ts';
import { CHECKS_PAGE, PAUSE_DONE_ACTION, pausePending, PENDING_HORIZON_MS, PENDING_SQL, pendingMark, REVOKE_ACTIONS, TooManyChecksError } from './pause.ts';
import type { ProofOutcome, ProofProbe, ProofRequest } from './probe.ts';

/** A job of the worker (Q-62 answer 5, T-152): needs migration 0003-99 (audit_log_source_check with `system`) deployed first. */
export const AUDIT_SOURCE = 'system';
export const PAGE_RELEASED_ACTION = 'statusPages.domain.released';

export const COMPANIES_SQL = 'SELECT id FROM orgs WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2';

/** $1 company, $2 last look at or before this is due, $3 limit. */
export const DUE_SQL = `SELECT id FROM domain_verifications
  WHERE org_id = $1 AND verified_at IS NOT NULL AND (last_checked_at IS NULL OR last_checked_at <= $2)
  ORDER BY last_checked_at ASC NULLS FIRST, id LIMIT $3`;

const ROW_COLUMNS = 'id, domain, method, challenge, verified_at, last_checked_at';
export const STAMP_LOCK_SQL = `SELECT ${ROW_COLUMNS} FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE SKIP LOCKED`;
/** Every domain row of the company, locked in id order (see the lock order above). */
export const ROWS_LOCK_SQL = `SELECT ${ROW_COLUMNS} FROM domain_verifications WHERE org_id = $1 ORDER BY id FOR NO KEY UPDATE`;
export const STAMP_SQL = 'UPDATE domain_verifications SET last_checked_at = $3 WHERE org_id = $1 AND id = $2';
export const SHARE_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE';

/** The confirmed pages $1 whose domain is $2 or ($3) a name below it ($4 = '.' || $2, $5 its length). */
export const COVERED_PAGES_SQL = `SELECT id, custom_domain, domain_verified_at FROM status_pages
  WHERE org_id = $1 AND domain_verified_at IS NOT NULL AND (custom_domain = $2 OR ($3::boolean AND right(custom_domain, $5::int) = $4))
  ORDER BY id FOR NO KEY UPDATE`;
/** The confirmed pages of company $1, no lock. */
export const CONFIRMED_PAGES_SQL = 'SELECT id, custom_domain, domain_verified_at FROM status_pages WHERE org_id = $1 AND domain_verified_at IS NOT NULL ORDER BY id';
/** Pages $2 of company $1 still confirmed, locked in id order. */
export const LOCK_PAGES_SQL = `SELECT id, custom_domain, domain_verified_at FROM status_pages
  WHERE org_id = $1 AND id = ANY ($2::uuid[]) AND domain_verified_at IS NOT NULL ORDER BY id FOR NO KEY UPDATE`;

/**
 * The latest entry of row $2 that opens or ends a streak: ours ($3), or an API look ($4) that found the proof. `since` is null in
 * entries that carry none.
 */
export const STREAK_SQL = `SELECT action, diff -> 'after' ->> 'proof_missing_since' AS since FROM audit_log
  WHERE org_id = $1 AND object_type = 'domain' AND object_id = $2
    AND (action = ANY ($3::text[]) OR (action = ANY ($4::text[]) AND diff -> 'after' ->> 'outcome' = 'verified'))
  ORDER BY at DESC, id DESC LIMIT 1`;

export const RELEASE_SQL = 'UPDATE domain_verifications SET verified_at = NULL WHERE org_id = $1 AND id = $2 AND last_checked_at = $3 RETURNING id';
export const CONFIRMED_SQL = 'SELECT domain, method FROM domain_verifications WHERE org_id = $1 AND verified_at IS NOT NULL';
export const RELEASE_PAGE_SQL = 'UPDATE status_pages SET domain_verified_at = NULL WHERE org_id = $1 AND id = $2';
export const AUDIT_SQL = `INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  VALUES ($1, $2, 'system', NULL, $3, $4, $5, NULL, $6::jsonb, $7)`;

const OrgRow = z.object({ id: z.uuid() });
const IdRow = z.object({ id: z.uuid() });
const DomainRow = z.object({
  id: z.uuid(),
  domain: z.string().min(1).max(253),
  method: z.enum(['dns', 'file']),
  challenge: z.string().min(16).max(128),
  verified_at: z.date().nullable(),
  last_checked_at: z.date().nullable(),
});
type DomainRow = z.infer<typeof DomainRow>;
const PageRow = z.object({ id: z.uuid(), custom_domain: z.string(), domain_verified_at: z.date() });
type PageRow = z.infer<typeof PageRow>;
const ConfirmedRow = z.object({ domain: z.string(), method: z.enum(['dns', 'file']) });
const StreakRow = z.object({ action: z.string(), since: z.string().nullable() });

type Query = TenantScope<unknown>['query'];

export interface ReverifySweepOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  readonly probe: ProofProbe;
  /** Default INTERIM_REVERIFY_PARAMS. */
  readonly params?: ReverifyParams;
  /** Checks read at a time when a pause is planned (T-353). Default CHECKS_PAGE (pause.ts). */
  readonly checksPage?: number;
  /** Milliseconds since the epoch; default Date.now (the API stamps its looks with the time of its process as well). */
  readonly clock?: () => number;
  /** Pause after a tick. Default 60 s. */
  readonly tickMs?: number;
  /**
   * The first tick after a start; default `tickMs`. Nothing here is urgent: a deploy that restarts every worker does not send a burst
   * of look-ups at once, and a short-lived process (a test of the worker's wiring) looks at no domain. 0: at once.
   */
  readonly firstTickMs?: number;
  /** Companies read per tick (one short transaction each). Default 100. */
  readonly companiesPerTick?: number;
  /** Looks per tick, one after another. Default 20. */
  readonly looksPerTick?: number;
  /** Looks of one company per pass, so one company with many domains does not starve the others. Default 5. */
  readonly looksPerCompany?: number;
  readonly scopeTimeoutMs?: number;
  /** The company ids after `after`, in id order, at most `limit`. Default: dozor_system reads orgs (tests narrow it to their companies). */
  readonly companies?: (after: string | null, limit: number) => Promise<readonly string[]>;
}

export type LookResult =
  | { readonly status: 'skipped'; readonly reason: 'busy_or_gone' | 'not_confirmed' | 'not_due' }
  | { readonly status: 'superseded'; readonly reason: 'gone' | 'looked_again' | 'not_confirmed' }
  | { readonly status: 'looked'; readonly look: ProofOutcome; readonly decision: Decision['kind']; readonly pagesReleased: number; readonly checksPaused: number };

export interface ReverifyReport {
  readonly companies: number;
  /** Looks that got an answer or none (`unreachable` included). */
  readonly looked: number;
  /** Looks without a usable answer. */
  readonly unreachable: number;
  readonly released: number;
  /** Page claims released: with a released domain, or because no confirmed domain covered them any more. */
  readonly pagesReleased: number;
  /** Checks whose cloud runs a pause after a release paused (T-353), in this tick. */
  readonly checksPaused: number;
  readonly failed: number;
  /** The pass over all companies is complete; the next tick starts from the first company again. */
  readonly wrapped: boolean;
}

const positive = (name: string, value: number): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`domain reverify: ${name} must be a positive integer`);
  return value;
};

const iso = (ms: number): string => new Date(ms).toISOString();

const audit = (query: Query, orgId: string, action: string, objectType: string, objectId: string, diff: Record<string, unknown>): Promise<unknown> =>
  query(AUDIT_SQL, [orgId, uuidv7(), action, objectType, objectId, JSON.stringify(diff), AUDIT_SOURCE]);

/** Clears the claim of a locked, confirmed page and audits it. */
async function releasePage(query: Query, orgId: string, page: PageRow, after: Record<string, unknown>): Promise<void> {
  await query(RELEASE_PAGE_SQL, [orgId, page.id]);
  await audit(query, orgId, PAGE_RELEASED_ACTION, 'status_page', page.id, {
    before: { custom_domain: page.custom_domain, domain_verified_at: iso(page.domain_verified_at.getTime()) },
    after: { custom_domain: page.custom_domain, domain_verified_at: null, ...after },
  });
}

const confirmedOf = (rows: readonly DomainRow[]): ConfirmedDomain[] => rows.filter((row) => row.verified_at !== null).map((row) => ({ domain: row.domain, method: row.method }));

export class ReverifySweep {
  readonly #o: ReverifySweepOptions;
  readonly #params: ReverifyParams;
  readonly #clock: () => number;
  readonly #tickMs: number;
  readonly #firstTickMs: number;
  readonly #companies: number;
  readonly #looks: number;
  readonly #perCompany: number;
  readonly #timeoutMs: number;
  readonly #checksPage: number;
  #cursor: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  /** Each start gets its own number: a loop of an earlier start never schedules itself again. */
  #generation = 0;
  #abort = new AbortController();

  constructor(options: ReverifySweepOptions) {
    this.#o = options;
    this.#params = validParams(options.params ?? INTERIM_REVERIFY_PARAMS);
    this.#clock = options.clock ?? Date.now;
    this.#tickMs = positive('tickMs', options.tickMs ?? 60_000);
    const first = options.firstTickMs ?? this.#tickMs;
    if (!Number.isSafeInteger(first) || first < 0) throw new RangeError('domain reverify: firstTickMs must be a non-negative integer');
    this.#firstTickMs = first;
    this.#companies = positive('companiesPerTick', options.companiesPerTick ?? 100);
    this.#looks = positive('looksPerTick', options.looksPerTick ?? 20);
    this.#perCompany = positive('looksPerCompany', options.looksPerCompany ?? 5);
    this.#timeoutMs = positive('scopeTimeoutMs', options.scopeTimeoutMs ?? 10_000);
    this.#checksPage = positive('checksPage', options.checksPage ?? CHECKS_PAGE);
  }

  get cursor(): string | null {
    return this.#cursor;
  }

  /**
   * Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. A start while the tick of an earlier start
   * is still in flight (a stop not awaited) begins after that tick: never two ticks at once.
   */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#generation += 1;
    const generation = this.#generation;
    const live = (): boolean => !this.#stopped && generation === this.#generation;
    const loop = (): void => {
      if (!live() || this.#running !== null) return;
      const signal = this.#abort.signal;
      const run: Promise<unknown> = this.tick()
        .catch((error: unknown) => {
          // A tick ended by the stop is no failure.
          if (!signal.aborted) this.#o.logger.error('domains.reverify_tick_failed', error);
        })
        .finally(() => {
          if (this.#running === run) this.#running = null;
          if (live()) this.#timer = setTimeout(loop, this.#tickMs);
        });
      this.#running = run;
    };
    // A new signal only once the tick of an earlier start has ended: that tick keeps the aborted one to its end.
    const begin = (): void => {
      if (!live()) return;
      this.#abort = new AbortController();
      if (this.#firstTickMs === 0) loop();
      else this.#timer = setTimeout(loop, this.#firstTickMs);
    };
    const previous = this.#running;
    if (previous === null) begin();
    else void previous.finally(() => setImmediate(begin));
  }

  /** The options of every scope: the stop cancels the statement in flight (the transaction rolls back). */
  #scopeOptions(): { readonly timeoutMs: number; readonly signal: AbortSignal } {
    return { timeoutMs: this.#timeoutMs, signal: this.#abort.signal };
  }

  /**
   * Stops the timer, aborts the tick in flight (the statement in flight is cancelled, a look ends as no answer, no further company or
   * row is started; a row stamped already is looked at again after the interval) and waits for the tick to end.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isFinite(now)) throw new RangeError('domain reverify: the clock gave no valid time');
    return now;
  }

  async #companyIds(): Promise<readonly string[]> {
    if (this.#o.companies !== undefined) return this.#o.companies(this.#cursor, this.#companies);
    const rows = await this.#o.system.system(({ query }) => query(COMPANIES_SQL, [this.#cursor, this.#companies]), this.#scopeOptions());
    return rows.map((row) => OrgRow.parse(row).id);
  }

  /** One bounded pass: at most `companiesPerTick` companies and `looksPerTick` looks. */
  async tick(): Promise<ReverifyReport> {
    const orgIds = (await this.#companyIds()).map((id) => z.uuid().parse(id));
    const signal = this.#abort.signal;
    let budget = this.#looks;
    let companies = 0;
    let looked = 0;
    let unreachable = 0;
    let released = 0;
    let pagesReleased = 0;
    let checksPaused = 0;
    let failed = 0;
    let unfinished = false;
    for (const orgId of orgIds) {
      if (budget <= 0 || signal.aborted) {
        unfinished = true;
        break;
      }
      let pass: { due: string[]; pagesReleased: number; checksPaused: number };
      try {
        pass = await this.companyPass(orgId, Math.min(budget, this.#perCompany));
      } catch (error) {
        // Ended by the stop: no failure, the company is taken again on the next start.
        if (signal.aborted) {
          unfinished = true;
          break;
        }
        failed += 1;
        this.#o.logger.error('domains.reverify_due_failed', error, { orgId });
        this.#cursor = orgId;
        continue;
      }
      companies += 1;
      pagesReleased += pass.pagesReleased;
      checksPaused += pass.checksPaused;
      for (const id of pass.due) {
        if (signal.aborted) break;
        budget -= 1;
        const result = await this.reverifyLogged(orgId, id);
        if (result === 'stopped') break;
        if (result === 'failed') failed += 1;
        else if (result.status === 'looked') {
          looked += 1;
          if (result.look === 'unreachable') unreachable += 1;
          if (result.decision === 'release') released += 1;
          pagesReleased += result.pagesReleased;
          checksPaused += result.checksPaused;
        }
      }
      if (signal.aborted) {
        unfinished = true;
        break;
      }
      this.#cursor = orgId;
    }
    const wrapped = !unfinished && orgIds.length < this.#companies;
    if (wrapped) this.#cursor = null;
    const report = { companies, looked, unreachable, released, pagesReleased, checksPaused, failed, wrapped };
    if (released > 0 || pagesReleased > 0 || checksPaused > 0 || failed > 0) this.#o.logger.info('domains.reverify_pass', report);
    return report;
  }

  /** Step 2 of the top of the file for one company: uncovered page claims released, then the due rows. */
  async companyPass(orgId: string, limit: number): Promise<{ due: string[]; pagesReleased: number; checksPaused: number }> {
    const before = new Date(this.#now() - this.#params.intervalMs);
    const pass = await this.#o.app.tenant(orgId, this.#scopeOptions(), async (scope) => {
      const pagesReleased = await this.#releaseUncovered(scope);
      const due = (await scope.query(DUE_SQL, [orgId, before, limit])).map((row) => IdRow.parse(row).id);
      // A plain read: the locks are taken only when a revoke still waits for its pause.
      const pending = (await scope.query(PENDING_SQL, [orgId, REVOKE_ACTIONS, PAUSE_DONE_ACTION, PENDING_HORIZON_MS])).length > 0;
      return { due, pagesReleased, pending };
    });
    if (pass.pagesReleased > 0) this.#o.logger.info('domains.reverify_uncovered_pages_released', { orgId, pagesReleased: pass.pagesReleased });
    const checksPaused = pass.pending ? await this.pauseLogged(orgId) : 0;
    return { due: pass.due, pagesReleased: pass.pagesReleased, checksPaused };
  }

  /**
   * The pauses still pending in the company (pause.ts pausePending), in a transaction of their own; returns the checks paused. A failure
   * is logged and leaves them pending for the next pass: it never undoes a release.
   */
  async pauseLogged(orgId: string): Promise<number> {
    try {
      const report = await this.#o.app.tenant(orgId, this.#scopeOptions(), ({ query }) =>
        pausePending(query, orgId, { at: new Date(this.#now()), page: this.#checksPage }, (action, objectType, objectId, diff) =>
          audit(query, orgId, action, objectType, objectId, diff),
        ),
      );
      if (report.domains > 0) this.#o.logger.info('domains.checks_paused', { orgId, domains: report.domains, checksPaused: report.paused.length });
      return report.paused.length;
    } catch (error) {
      if (this.#abort.signal.aborted) return 0;
      if (error instanceof TooManyChecksError) this.#o.logger.warn('domains.checks_pause_too_many', { orgId, limit: error.limit });
      else this.#o.logger.error('domains.checks_pause_failed', error, { orgId });
      return 0;
    }
  }

  /** The confirmed rows of a company whose last look is at least the interval old, oldest first (and step 2's page claims). */
  async due(orgId: string, limit: number): Promise<string[]> {
    return (await this.companyPass(orgId, limit)).due;
  }

  /** Page claims no confirmed domain of the company covers: a plain read first, the locks only when there is one. */
  async #releaseUncovered(scope: TenantScope<unknown>): Promise<number> {
    const { query, orgId } = scope;
    const pages = (await query(CONFIRMED_PAGES_SQL, [orgId])).map((row) => PageRow.parse(row));
    if (pages.length === 0) return 0;
    const confirmed: ConfirmedDomain[] = (await query(CONFIRMED_SQL, [orgId])).map((row) => ConfirmedRow.parse(row));
    const candidates = pages.filter((page) => !confirmed.some((domain) => covers(domain, page.custom_domain)));
    if (candidates.length === 0) return 0;
    await query(SHARE_COMPANY_SQL, [orgId]);
    const locked = (await query(LOCK_PAGES_SQL, [orgId, candidates.map((page) => page.id)])).map((row) => PageRow.parse(row));
    const rows = (await query(ROWS_LOCK_SQL, [orgId])).map((row) => DomainRow.parse(row));
    const confirmedNow = confirmedOf(rows);
    let released = 0;
    for (const page of locked) {
      if (confirmedNow.some((domain) => covers(domain, page.custom_domain))) continue;
      await releasePage(query, orgId, page, { reason: 'no_confirmed_domain' });
      released += 1;
    }
    return released;
  }

  /** `stopped`: the stop cancelled it (no failure, nothing written by its cancelled transaction). */
  async reverifyLogged(orgId: string, id: string): Promise<LookResult | 'failed' | 'stopped'> {
    const signal = this.#abort.signal;
    try {
      return await this.reverify(orgId, id);
    } catch (error) {
      if (signal.aborted) return 'stopped';
      this.#o.logger.error('domains.reverify_failed', error, { orgId, domainId: id });
      return 'failed';
    }
  }

  /** Stamp, look, settle one domain row (see the top of the file). */
  async reverify(orgId: string, id: string): Promise<LookResult> {
    const stamped = await this.#o.app.tenant(orgId, this.#scopeOptions(), (scope) => this.#stamp(scope, id));
    if (stamped.kind === 'skipped') return { status: 'skipped', reason: stamped.reason };
    const { row, stamp } = stamped;
    const look = await this.#look({ domain: row.domain, method: row.method, challenge: row.challenge }, { orgId, domainId: id });
    // No answer: nothing to write, the stamp of step 3 stays and the row is looked at again after the interval.
    if (look === 'unreachable') return { status: 'looked', look, decision: 'keep', pagesReleased: 0, checksPaused: 0 };
    const result = await this.#o.app.tenant(orgId, this.#scopeOptions(), (scope) => this.#settle(scope, row, stamp, look));
    if (result.status === 'looked' && result.decision === 'release') {
      // The release is committed; its pause follows in a transaction of its own (pending until done, see the top of the file).
      const checksPaused = await this.pauseLogged(orgId);
      this.#o.logger.info('domains.reverify_released', { orgId, domainId: id, pagesReleased: result.pagesReleased, checksPaused });
      return { ...result, checksPaused };
    }
    return result;
  }

  async #stamp(scope: TenantScope<unknown>, id: string): Promise<{ kind: 'skipped'; reason: 'busy_or_gone' | 'not_confirmed' | 'not_due' } | { kind: 'stamped'; row: DomainRow; stamp: Date }> {
    const { query, orgId } = scope;
    const [raw] = await query(STAMP_LOCK_SQL, [orgId, id]);
    if (raw === undefined) return { kind: 'skipped', reason: 'busy_or_gone' };
    const row = DomainRow.parse(raw);
    if (row.verified_at === null) return { kind: 'skipped', reason: 'not_confirmed' };
    const now = this.#now();
    if (row.last_checked_at !== null && row.last_checked_at.getTime() > now - this.#params.intervalMs) return { kind: 'skipped', reason: 'not_due' };
    const stamp = new Date(now);
    await query(STAMP_SQL, [orgId, id, stamp]);
    return { kind: 'stamped', row, stamp };
  }

  async #look(request: ProofRequest, ids: { orgId: string; domainId: string }): Promise<ProofOutcome> {
    try {
      const outcome = await this.#o.probe.look(request, this.#abort.signal);
      return outcome === 'verified' || outcome === 'not_found' ? outcome : 'unreachable';
    } catch (error) {
      // A look that throws is no answer: it never counts as a proof that is gone.
      this.#o.logger.error('domains.reverify_look_failed', error, ids);
      return 'unreachable';
    }
  }

  async #settle(scope: TenantScope<unknown>, before: DomainRow, stamp: Date, look: 'verified' | 'not_found'): Promise<LookResult> {
    const { query, orgId } = scope;
    await query(SHARE_COMPANY_SQL, [orgId]);
    const pages =
      look === 'not_found'
        ? (await query(COVERED_PAGES_SQL, [orgId, before.domain, COVERAGE[before.method] === 'subdomains', `.${before.domain}`, before.domain.length + 1])).map((page) =>
            PageRow.parse(page),
          )
        : [];
    const rows = (await query(ROWS_LOCK_SQL, [orgId])).map((entry) => DomainRow.parse(entry));
    const row = rows.find((entry) => entry.id === before.id);
    if (row === undefined) return { status: 'superseded', reason: 'gone' };
    if (row.last_checked_at === null || row.last_checked_at.getTime() !== stamp.getTime()) return { status: 'superseded', reason: 'looked_again' };
    if (row.verified_at === null) return { status: 'superseded', reason: 'not_confirmed' };
    const [latest] = (await query(STREAK_SQL, [orgId, row.id, STREAK_ACTIONS, API_OUTCOME_ACTIONS])).map((entry) => StreakRow.parse(entry));
    const decision = decide(look, streakOf(latest, row.verified_at), stamp.getTime(), this.#params.graceMs);
    let pagesReleased = 0;
    switch (decision.kind) {
      case 'keep':
        break;
      case 'missing':
        await audit(query, orgId, REVERIFY_ACTIONS.missing, 'domain', row.id, {
          before: { verified_at: iso(row.verified_at.getTime()), proof: 'present' },
          after: { verified_at: iso(row.verified_at.getTime()), proof: 'missing', proof_missing_since: iso(decision.since), grace_ms: this.#params.graceMs },
        });
        break;
      case 'restored':
        await audit(query, orgId, REVERIFY_ACTIONS.restored, 'domain', row.id, {
          before: { proof: 'missing', proof_missing_since: iso(decision.since) },
          after: { proof: 'present' },
        });
        break;
      case 'release': {
        // The row is locked with this stamp: the update cannot miss it; if it did, the whole settle rolls back.
        if ((await query(RELEASE_SQL, [orgId, row.id, stamp])).length !== 1) throw new Error('domain reverify: a locked row with the stamp of this look was not released');
        await audit(query, orgId, REVERIFY_ACTIONS.released, 'domain', row.id, {
          before: { domain: row.domain, method: row.method, verified_at: iso(row.verified_at.getTime()), proof_missing_since: iso(decision.since) },
          after: {
            domain: row.domain,
            method: row.method,
            verified_at: null,
            proof_missing_since: iso(decision.since),
            released_at: iso(stamp.getTime()),
            // T-353: the pause of the checks follows after the commit (pause.ts); pending until `domains.checks_paused` is written.
            ...pendingMark(row.domain, row.method),
          },
        });
        const others = confirmedOf(rows.filter((entry) => entry.id !== row.id));
        for (const page of pages) {
          if (!covers(row, page.custom_domain)) continue;
          if (others.some((other) => covers(other, page.custom_domain))) continue;
          await releasePage(query, orgId, page, { domain_id: row.id, reason: 'proof_gone' });
          pagesReleased += 1;
        }
        break;
      }
      default:
        throw new RangeError('domain reverify: unknown decision');
    }
    return { status: 'looked', look, decision: decision.kind, pagesReleased, checksPaused: 0 };
  }
}
