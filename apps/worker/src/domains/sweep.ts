// The re-verification of confirmed domains (T-277, found during the T-090 review). A company that confirmed a domain and lost it kept the
// confirmation for ever: its status page held the unique verified claim on the name (status_pages_custom_domain_key) and the new owner
// got 409. This sweep looks at every confirmed domain again every `intervalMs` and releases a confirmation whose proof stayed
// definitely gone for `graceMs` (params.ts, INTERIM; decide.ts for the rules). No leader, like the other sweeps of the worker:
//  1. companies: dozor_system pages through the company ids (orgs.id is all it may read), a cursor over passes like the janitor;
//  2. due: in the scope of each company (dozor_app, RLS) the confirmed rows whose last look (`last_checked_at`, of the API or of this
//     sweep) is older than the interval, oldest first, at most `looksPerCompany`;
//  3. stamp (short transaction): the row FOR NO KEY UPDATE SKIP LOCKED, judged due again under the lock, `last_checked_at` = now. A
//     second worker finds it locked or freshly stamped and leaves it; the API's cooldown counts from it as from its own looks;
//  4. look: the proof (probe.ts) with no transaction or connection held;
//  5. settle (short transaction), only for an answer (`verified`, `not_found`): the company FOR KEY SHARE, for `not_found` the status
//     pages the row covers FOR NO KEY UPDATE (id order), then the row FOR NO KEY UPDATE: the lock order of the API's verify-domain
//     (company, page, row). The outcome is written only when the row still carries the stamp of step 3 and is still confirmed (an API
//     look meanwhile wins). A release clears `verified_at` of the row and `domain_verified_at` of every page it covered that no other
//     confirmed domain of the company covers, so the unique claim on the name is free. Every change is audited (actor `system`).
// What a release does NOT do: cloud checks of hosts below the domain keep running as they are. The limits of unconfirmed domains
// (BUSINESS_LOGIC 12, Q-06) are judged by the API when a check is saved (domains/limits.ts), exactly as after an API look that finds
// the proof gone (VERIFY_POLICY.onProofGone `revoke`); re-judging existing checks when a confirmation ends is T-213 (API side).
import { uuidv7, type AppDatabase, type SystemDatabase, type TenantScope } from '@dozor/database/client';
import { z } from 'zod';
import type { Logger } from '../logger.ts';
import { type ConfirmedDomain, covers, COVERAGE, type Decision, decide, REVERIFY_ACTIONS, STREAK_ACTIONS, streakOf } from './decide.ts';
import { INTERIM_REVERIFY_PARAMS, type ReverifyParams, validParams } from './params.ts';
import type { ProofOutcome, ProofProbe, ProofRequest } from './probe.ts';

/** INTERIM like the janitor's (scopes.ts AUDIT_SOURCE): audit_log.source has no value for a job of the worker; open for the owner. */
export const AUDIT_SOURCE = 'api';
export const PAGE_RELEASED_ACTION = 'statusPages.domain.released';

export const COMPANIES_SQL = 'SELECT id FROM orgs WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2';

/** $1 company, $2 last look at or before this is due, $3 limit. */
export const DUE_SQL = `SELECT id FROM domain_verifications
  WHERE org_id = $1 AND verified_at IS NOT NULL AND (last_checked_at IS NULL OR last_checked_at <= $2)
  ORDER BY last_checked_at ASC NULLS FIRST, id LIMIT $3`;

const ROW_COLUMNS = 'id, domain, method, challenge, verified_at, last_checked_at';
export const STAMP_LOCK_SQL = `SELECT ${ROW_COLUMNS} FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE SKIP LOCKED`;
export const SETTLE_LOCK_SQL = `SELECT ${ROW_COLUMNS} FROM domain_verifications WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`;
export const STAMP_SQL = 'UPDATE domain_verifications SET last_checked_at = $3 WHERE org_id = $1 AND id = $2';
export const SHARE_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE';

/** The confirmed pages $1 whose domain is $2 or ($3) a name below it ($4 = '.' || $2, $5 its length). */
export const COVERED_PAGES_SQL = `SELECT id, custom_domain, domain_verified_at FROM status_pages
  WHERE org_id = $1 AND domain_verified_at IS NOT NULL AND (custom_domain = $2 OR ($3::boolean AND right(custom_domain, $5::int) = $4))
  ORDER BY id FOR NO KEY UPDATE`;

/** The latest streak entry of row $2 ($3 the actions); `since` is null in entries that carry none. */
export const STREAK_SQL = `SELECT action, diff -> 'after' ->> 'proof_missing_since' AS since FROM audit_log
  WHERE org_id = $1 AND object_type = 'domain' AND object_id = $2 AND action = ANY ($3::text[])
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
const ConfirmedRow = z.object({ domain: z.string(), method: z.enum(['dns', 'file']) });
const StreakRow = z.object({ action: z.string(), since: z.string().nullable() });

export interface ReverifySweepOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  readonly probe: ProofProbe;
  /** Default INTERIM_REVERIFY_PARAMS. */
  readonly params?: ReverifyParams;
  /** Milliseconds since the epoch; default Date.now (the API stamps its looks with the time of its process as well). */
  readonly clock?: () => number;
  /** Default 60 s. */
  readonly tickMs?: number;
  /** Companies read per tick (one short transaction each). Default 100. */
  readonly companiesPerTick?: number;
  /** Looks per tick, one after another. Default 20. */
  readonly looksPerTick?: number;
  /** Looks of one company per pass, so one company with many domains does not starve the others. Default 5. */
  readonly looksPerCompany?: number;
  readonly scopeTimeoutMs?: number;
}

export type LookResult =
  | { readonly status: 'skipped'; readonly reason: 'busy_or_gone' | 'not_confirmed' | 'not_due' }
  | { readonly status: 'superseded'; readonly reason: 'gone' | 'looked_again' | 'not_confirmed' }
  | { readonly status: 'looked'; readonly look: ProofOutcome; readonly decision: Decision['kind']; readonly pagesReleased: number };

export interface ReverifyReport {
  readonly companies: number;
  readonly looked: number;
  readonly released: number;
  readonly failed: number;
  /** The pass over all companies is complete; the next tick starts from the first company again. */
  readonly wrapped: boolean;
}

const positive = (name: string, value: number): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`domain reverify: ${name} must be a positive integer`);
  return value;
};

const iso = (ms: number): string => new Date(ms).toISOString();

export class ReverifySweep {
  readonly #o: ReverifySweepOptions;
  readonly #params: ReverifyParams;
  readonly #clock: () => number;
  readonly #tickMs: number;
  readonly #companies: number;
  readonly #looks: number;
  readonly #perCompany: number;
  readonly #timeoutMs: number;
  #cursor: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;
  #abort = new AbortController();

  constructor(options: ReverifySweepOptions) {
    this.#o = options;
    this.#params = validParams(options.params ?? INTERIM_REVERIFY_PARAMS);
    this.#clock = options.clock ?? Date.now;
    this.#tickMs = positive('tickMs', options.tickMs ?? 60_000);
    this.#companies = positive('companiesPerTick', options.companiesPerTick ?? 100);
    this.#looks = positive('looksPerTick', options.looksPerTick ?? 20);
    this.#perCompany = positive('looksPerCompany', options.looksPerCompany ?? 5);
    this.#timeoutMs = positive('scopeTimeoutMs', options.scopeTimeoutMs ?? 10_000);
  }

  get cursor(): string | null {
    return this.#cursor;
  }

  /** Ticks every `tickMs` until `stop`; a failed tick is logged and the next one tries again. */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#abort = new AbortController();
    const loop = (): void => {
      if (this.#stopped) return;
      this.#running = this.tick()
        .catch((error: unknown) => this.#o.logger.error('domains.reverify_tick_failed', error))
        .finally(() => {
          this.#running = null;
          if (!this.#stopped) this.#timer = setTimeout(loop, this.#tickMs);
        });
    };
    loop();
  }

  /** Stops the timer, aborts a look in flight (its row is looked at again after the interval) and waits for the tick. */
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

  /** One bounded pass: at most `companiesPerTick` companies and `looksPerTick` looks. */
  async tick(): Promise<ReverifyReport> {
    const rows = await this.#o.system.system(({ query }) => query(COMPANIES_SQL, [this.#cursor, this.#companies]), { timeoutMs: this.#timeoutMs });
    const orgIds = rows.map((row) => OrgRow.parse(row).id);
    let budget = this.#looks;
    let companies = 0;
    let looked = 0;
    let released = 0;
    let failed = 0;
    let unfinished = false;
    for (const orgId of orgIds) {
      if (budget <= 0 || this.#abort.signal.aborted) {
        unfinished = true;
        break;
      }
      let due: string[];
      try {
        due = await this.due(orgId, Math.min(budget, this.#perCompany));
      } catch (error) {
        failed += 1;
        this.#o.logger.error('domains.reverify_due_failed', error, { orgId });
        this.#cursor = orgId;
        continue;
      }
      companies += 1;
      for (const id of due) {
        if (this.#abort.signal.aborted) break;
        budget -= 1;
        const result = await this.reverifyLogged(orgId, id);
        if (result === 'failed') failed += 1;
        else if (result.status === 'looked') {
          looked += 1;
          if (result.decision === 'release') released += 1;
        }
      }
      if (this.#abort.signal.aborted) {
        unfinished = true;
        break;
      }
      this.#cursor = orgId;
    }
    const wrapped = !unfinished && orgIds.length < this.#companies;
    if (wrapped) this.#cursor = null;
    const report = { companies, looked, released, failed, wrapped };
    if (released > 0 || failed > 0) this.#o.logger.info('domains.reverify_pass', report);
    return report;
  }

  /** The confirmed rows of a company whose last look is at least the interval old, oldest first. */
  async due(orgId: string, limit: number): Promise<string[]> {
    const before = new Date(this.#now() - this.#params.intervalMs);
    const rows = await this.#o.app.tenant(orgId, { timeoutMs: this.#timeoutMs }, ({ query }) => query(DUE_SQL, [orgId, before, limit]));
    return rows.map((row) => IdRow.parse(row).id);
  }

  async reverifyLogged(orgId: string, id: string): Promise<LookResult | 'failed'> {
    try {
      return await this.reverify(orgId, id);
    } catch (error) {
      this.#o.logger.error('domains.reverify_failed', error, { orgId, domainId: id });
      return 'failed';
    }
  }

  /** Stamp, look, settle one domain row (see the top of the file). */
  async reverify(orgId: string, id: string): Promise<LookResult> {
    const stamped = await this.#o.app.tenant(orgId, { timeoutMs: this.#timeoutMs }, (scope) => this.#stamp(scope, id));
    if (stamped.kind === 'skipped') return { status: 'skipped', reason: stamped.reason };
    const { row, stamp } = stamped;
    const look = await this.#look({ domain: row.domain, method: row.method, challenge: row.challenge }, { orgId, domainId: id });
    // No answer: nothing to write, the stamp of step 3 stays and the row is looked at again after the interval.
    if (look === 'unreachable') return { status: 'looked', look, decision: 'keep', pagesReleased: 0 };
    const result = await this.#o.app.tenant(orgId, { timeoutMs: this.#timeoutMs }, (scope) => this.#settle(scope, row, stamp, look));
    if (result.status === 'looked' && result.decision === 'release') {
      this.#o.logger.info('domains.reverify_released', { orgId, domainId: id, pagesReleased: result.pagesReleased });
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
    const [raw] = await query(SETTLE_LOCK_SQL, [orgId, before.id]);
    if (raw === undefined) return { status: 'superseded', reason: 'gone' };
    const row = DomainRow.parse(raw);
    if (row.last_checked_at === null || row.last_checked_at.getTime() !== stamp.getTime()) return { status: 'superseded', reason: 'looked_again' };
    if (row.verified_at === null) return { status: 'superseded', reason: 'not_confirmed' };
    const [latest] = (await query(STREAK_SQL, [orgId, row.id, STREAK_ACTIONS])).map((entry) => StreakRow.parse(entry));
    const decision = decide(look, streakOf(latest, row.verified_at), stamp.getTime(), this.#params.graceMs);
    const audit = (action: string, objectType: string, objectId: string, diff: Record<string, unknown>): Promise<unknown> =>
      query(AUDIT_SQL, [orgId, uuidv7(), action, objectType, objectId, JSON.stringify(diff), AUDIT_SOURCE]);
    let pagesReleased = 0;
    switch (decision.kind) {
      case 'keep':
        break;
      case 'missing':
        await audit(REVERIFY_ACTIONS.missing, 'domain', row.id, {
          before: { verified_at: iso(row.verified_at.getTime()), proof: 'present' },
          after: { verified_at: iso(row.verified_at.getTime()), proof: 'missing', proof_missing_since: iso(decision.since), grace_ms: this.#params.graceMs },
        });
        break;
      case 'restored':
        await audit(REVERIFY_ACTIONS.restored, 'domain', row.id, {
          before: { proof: 'missing', proof_missing_since: iso(decision.since) },
          after: { proof: 'present' },
        });
        break;
      case 'release': {
        // The row is locked with this stamp: the update cannot miss it; if it did, the whole settle rolls back.
        if ((await query(RELEASE_SQL, [orgId, row.id, stamp])).length !== 1) throw new Error('domain reverify: a locked row with the stamp of this look was not released');
        await audit(REVERIFY_ACTIONS.released, 'domain', row.id, {
          before: { domain: row.domain, method: row.method, verified_at: iso(row.verified_at.getTime()), proof_missing_since: iso(decision.since) },
          after: { domain: row.domain, method: row.method, verified_at: null, proof_missing_since: iso(decision.since), released_at: iso(stamp.getTime()) },
        });
        const confirmed: ConfirmedDomain[] = (await query(CONFIRMED_SQL, [orgId])).map((entry) => ConfirmedRow.parse(entry));
        for (const page of pages) {
          if (!covers(row, page.custom_domain)) continue;
          if (confirmed.some((other) => covers(other, page.custom_domain))) continue;
          await query(RELEASE_PAGE_SQL, [orgId, page.id]);
          await audit(PAGE_RELEASED_ACTION, 'status_page', page.id, {
            before: { custom_domain: page.custom_domain, domain_verified_at: iso(page.domain_verified_at.getTime()) },
            after: { custom_domain: page.custom_domain, domain_verified_at: null, domain_id: row.id },
          });
          pagesReleased += 1;
        }
        break;
      }
      default:
        throw new RangeError('domain reverify: unknown decision');
    }
    return { status: 'looked', look, decision: decision.kind, pagesReleased };
  }
}
