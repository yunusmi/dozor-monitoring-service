// SLO burn alerts (T-328, BUSINESS_LOGIC 8): "×14 за 1 ч → critical; ×6 за 6 ч → critical; ×1 за 3 дня → warning в дайджест".
// Every pass evaluates the critical rules of the SLOs of a company (core evaluateBurnAlerts over the counts of store.ts, windows ending at
// the last whole minute of the database clock) and writes one outbox row per firing rule, once per SLO, rule and bucket: the bucket is
// the window of the rule on the epoch grid (1 h, 6 h), so a burn that goes on is alerted again once per window, not on every pass.
// At most BURN_MAX_SLOS SLOs per pass and company, with their counts in at most two statements; a company with more goes on after the
// last SLO read at its next pass (a cursor per company in the job), so every SLO is reached.
// The warning rule is never sent alone: the digest reads it (`sloWarnings`, used by jobs/digest).
// Recipients are the policy of the composition (BurnPolicy.audience, open); the delivery resolves them at send time (T-340).
import { evaluateBurnAlerts, SloError, type BurnRule, type WindowCounts } from '@dozor/core/slo';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { OnceLog } from '../../notifier/digest/once-log.ts';
import { burnKey, sendOnce } from '../../notifier/digest/once.ts';
import { BURN_MAX_SLOS, CRITICAL_BURN_RULES, type BurnPolicy, WARNING_BURN_RULES } from '../../notifier/digest/params.ts';
import { type SloWarning, sloBurnPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';
import { countSlos, readSlos, type SloRead, sliCounts, type StoredSlo } from './store.ts';

const MINUTE_MS = 60_000;

/** The start of the bucket of `windowMs` that holds `atMs` (epoch grid). */
export function bucketOf(atMs: number, windowMs: number): number {
  return Math.floor(atMs / windowMs) * windowMs;
}

/** The end of the counted windows: the last whole minute (as the budget of the API). */
export function countedUntil(nowMs: number): number {
  return Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
}

export function checkBurnPolicy(policy: BurnPolicy): void {
  if (!Number.isSafeInteger(policy.minEvents) || policy.minEvents < 1) throw new RangeError('the burn policy needs minEvents >= 1');
  if (policy.audience !== 'critical_route' && policy.audience !== 'admins') throw new RangeError('the burn policy needs a known audience');
}

export interface FiringRule {
  readonly rule: BurnRule;
  readonly rate: number;
  readonly bad: number;
  readonly total: number;
}

/** The rules of `rules` that fire for an SLO with these counts. Pure; throws SloError when core cannot evaluate the SLO. */
export function firingRules(slo: StoredSlo, rules: readonly BurnRule[], windows: readonly WindowCounts[], minEvents: number): FiringRule[] {
  const out: FiringRule[] = [];
  for (const alert of evaluateBurnAlerts(slo.targetMilli, rules, windows, minEvents)) {
    const rule = rules.find((r) => r.id === alert.ruleId);
    const counts = windows.find((w) => w.windowMs === alert.windowMs);
    if (!alert.firing || rule === undefined || counts === undefined || alert.rate === null) continue;
    out.push({ rule, rate: alert.rate, bad: counts.bad, total: counts.total });
  }
  return out;
}

const windowsOf = (rules: readonly BurnRule[]): number[] => [...new Set(rules.map((r) => r.windowMs))];

/** The readable SLOs of a page; the others are reported once per SLO and version. */
function readable(reads: readonly SloRead[], orgId: string, once: OnceLog): StoredSlo[] {
  const out: StoredSlo[] = [];
  for (const read of reads) {
    if (read.ok) out.push(read.slo);
    else once.warn('slo_burn.slo_unreadable', `${orgId}:${read.id ?? '?'}`, read.version, { orgId, sloId: read.id, problem: read.problem });
  }
  return out;
}

/** Each readable SLO with the rules that fire for it; an SLO core refuses is reported once and left out. */
async function evaluate(
  query: Query,
  orgId: string,
  slos: readonly StoredSlo[],
  rules: readonly BurnRule[],
  toMs: number,
  minEvents: number,
  once: OnceLog,
): Promise<{ fired: { slo: StoredSlo; rules: FiringRule[] }[]; refused: number }> {
  const counts = await sliCounts(query, slos, toMs, windowsOf(rules));
  const fired: { slo: StoredSlo; rules: FiringRule[] }[] = [];
  let refused = 0;
  slos.forEach((slo, i) => {
    try {
      fired.push({ slo, rules: firingRules(slo, rules, counts[i] ?? [], minEvents) });
    } catch (error) {
      if (!(error instanceof SloError)) throw error;
      refused += 1;
      once.warn('slo_burn.slo_unreadable', `${orgId}:${slo.id}`, slo.version, { orgId, sloId: slo.id, problem: error.code });
    }
  });
  return { fired, refused };
}

export interface BurnDeps {
  readonly policy: BurnPolicy;
  readonly once: OnceLog;
}

export interface BurnPass {
  /** slos, unreadable, firing, sent, continued (1 when SLOs are left for the next pass). */
  readonly counts: Counts;
  /** Where the next pass of this company starts (after this SLO id); null: at the beginning. */
  readonly next: string | null;
}

/** One pass over (a page of) the SLOs of a company: the critical alerts that fire and were not sent in their bucket are written. */
export async function burnCompany(query: Query, orgId: string, nowMs: number, deps: BurnDeps, after?: string): Promise<BurnPass> {
  const toMs = countedUntil(nowMs);
  const page = await readSlos(query, orgId, BURN_MAX_SLOS, after);
  const slos = readable(page.reads, orgId, deps.once);
  const { fired, refused } = await evaluate(query, orgId, slos, CRITICAL_BURN_RULES, toMs, deps.policy.minEvents, deps.once);
  let firing = 0;
  let sent = 0;
  for (const { slo, rules } of fired) {
    for (const f of rules) {
      firing += 1;
      const bucketStart = bucketOf(toMs, f.rule.windowMs);
      const payload = sloBurnPayload({
        audience: deps.policy.audience,
        sloId: slo.id,
        ruleId: f.rule.id,
        windowMs: f.rule.windowMs,
        factor: f.rule.factor,
        rate: f.rate,
        bad: f.bad,
        total: f.total,
        bucketStart,
        at: toMs,
      });
      if ((await sendOnce(query, orgId, 'slo_burn', burnKey(slo.id, f.rule.id, bucketStart), payload)) !== null) sent += 1;
    }
  }
  const counts = { slos: slos.length - refused, unreadable: page.reads.length - slos.length + refused, firing, sent, ...(page.next === null ? {} : { continued: 1 }) };
  return { counts, next: page.next };
}

export interface SloWarnings {
  readonly warnings: SloWarning[];
  /** Firing warnings not listed (past `limit`). */
  readonly more: number;
  /** SLOs that were not evaluated: past BURN_MAX_SLOS, unreadable, or refused by core. */
  readonly skipped: number;
}

/**
 * The firing warning rules (x1 over 3 days) of the SLOs of a company at `nowMs`, for the digest: the first BURN_MAX_SLOS SLOs by id, at
 * most `limit` warnings listed, the rest counted; the SLOs not evaluated are counted (the digest says so, never a silent "all fine").
 */
export async function sloWarnings(query: Query, orgId: string, minEvents: number, nowMs: number, limit: number, once: OnceLog): Promise<SloWarnings> {
  const toMs = countedUntil(nowMs);
  const page = await readSlos(query, orgId, BURN_MAX_SLOS);
  const all = page.next === null ? page.reads.length : await countSlos(query, orgId);
  const slos = readable(page.reads, orgId, once);
  const { fired } = await evaluate(query, orgId, slos, WARNING_BURN_RULES, toMs, minEvents, once);
  const warnings: SloWarning[] = [];
  let more = 0;
  for (const { slo, rules } of fired) {
    for (const f of rules) {
      if (warnings.length >= limit) more += 1;
      else warnings.push({ sloId: slo.id, name: slo.name, ruleId: f.rule.id, windowMs: f.rule.windowMs, factor: f.rule.factor, rate: f.rate });
    }
  }
  return { warnings, more, skipped: Math.max(0, all - fired.length) };
}

export interface SloBurnJobOptions extends WalkOptions {
  /** The open choices (recipients, minimum sample): the composition passes them, INTERIM_BURN_POLICY until the owner answers. */
  readonly policy: BurnPolicy;
  /** The clock of the decisions; the database clock (SELECT now()) by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

/** The SLO burn alerts of every company: start() after the database is up, stop() before it closes (see notifier/digest/README.md). */
export class SloBurnJob {
  readonly #walk: CompanyWalk;
  /** Companies with more SLOs than one pass reads: where their next pass starts. Only such companies have an entry. */
  readonly #cursors = new Map<string, string>();

  constructor(options: SloBurnJobOptions) {
    checkBurnPolicy(options.policy);
    const clock = options.clock ?? databaseNow;
    const deps: BurnDeps = { policy: options.policy, once: new OnceLog(options.logger) };
    this.#walk = new CompanyWalk('slo_burn', options, async (orgId, inScope) => {
      const pass = await inScope(async (query) => burnCompany(query, orgId, await clock(query), deps, this.#cursors.get(orgId)));
      if (pass.next === null) this.#cursors.delete(orgId);
      else this.#cursors.set(orgId, pass.next);
      return pass.counts;
    });
  }

  start(): void {
    this.#walk.start();
  }

  stop(): Promise<void> {
    return this.#walk.stop();
  }

  tick(): Promise<WalkReport> {
    return this.#walk.tick();
  }
}
