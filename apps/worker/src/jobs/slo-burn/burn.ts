// SLO burn alerts (T-328, BUSINESS_LOGIC 8): "×14 за 1 ч → critical; ×6 за 6 ч → critical; ×1 за 3 дня → warning в дайджест".
// Every pass evaluates the critical rules of every SLO of a company (core evaluateBurnAlerts over the counts of store.ts, windows ending at
// the last whole minute of the database clock) and writes one outbox row per firing rule, once per SLO, rule and bucket: the bucket is
// the window of the rule on the epoch grid (1 h, 6 h), so a burn that goes on is alerted again once per window, not on every pass.
// The warning rule is never sent alone: the digest reads it (`sloWarnings`, used by jobs/digest).
// Recipients are the policy of the composition (BurnPolicy.audience, open); the delivery resolves them at send time (T-340).
import { evaluateBurnAlerts, SloError, type BurnRule } from '@dozor/core/slo';
import type { Logger } from '../../logger.ts';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { burnKey, sendOnce } from '../../notifier/digest/once.ts';
import { BURN_MAX_SLOS, CRITICAL_BURN_RULES, type BurnPolicy, WARNING_BURN_RULES } from '../../notifier/digest/params.ts';
import { type SloWarning, sloBurnPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';
import { burnCounts, readSlos, type StoredSlo } from './store.ts';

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

/** The rules of `rules` that fire for the SLO at `toMs`. A rule that core cannot evaluate for this SLO throws SloError. */
export async function firingRules(query: Query, slo: StoredSlo, rules: readonly BurnRule[], toMs: number, minEvents: number): Promise<FiringRule[]> {
  const windows = await burnCounts(query, slo.sli, toMs, [...new Set(rules.map((r) => r.windowMs))]);
  const alerts = evaluateBurnAlerts(slo.targetMilli, rules, windows, minEvents);
  const out: FiringRule[] = [];
  for (const alert of alerts) {
    const rule = rules.find((r) => r.id === alert.ruleId);
    const counts = windows.find((w) => w.windowMs === alert.windowMs);
    if (!alert.firing || rule === undefined || counts === undefined || alert.rate === null) continue;
    out.push({ rule, rate: alert.rate, bad: counts.bad, total: counts.total });
  }
  return out;
}

/** One pass over the SLOs of a company: the critical alerts that fire and were not sent in their bucket are written. */
export async function burnCompany(query: Query, orgId: string, policy: BurnPolicy, nowMs: number, logger: Logger): Promise<Counts> {
  const toMs = countedUntil(nowMs);
  let slos = 0;
  let unreadable = 0;
  let firing = 0;
  let sent = 0;
  for (const read of await readSlos(query, orgId, BURN_MAX_SLOS)) {
    if (!read.ok) {
      unreadable += 1;
      logger.warn('slo_burn.slo_unreadable', { orgId, sloId: read.id, problem: read.problem });
      continue;
    }
    slos += 1;
    let fired: FiringRule[];
    try {
      fired = await firingRules(query, read.slo, CRITICAL_BURN_RULES, toMs, policy.minEvents);
    } catch (error) {
      if (!(error instanceof SloError)) throw error;
      unreadable += 1;
      logger.warn('slo_burn.slo_unreadable', { orgId, sloId: read.slo.id, problem: error.code });
      continue;
    }
    for (const f of fired) {
      firing += 1;
      const bucketStart = bucketOf(toMs, f.rule.windowMs);
      const payload = sloBurnPayload({
        audience: policy.audience,
        sloId: read.slo.id,
        ruleId: f.rule.id,
        windowMs: f.rule.windowMs,
        factor: f.rule.factor,
        rate: f.rate,
        bad: f.bad,
        total: f.total,
        bucketStart,
        at: toMs,
      });
      if ((await sendOnce(query, orgId, 'slo_burn', burnKey(read.slo.id, f.rule.id, bucketStart), payload)) !== null) sent += 1;
    }
  }
  return { slos, unreadable, firing, sent };
}

/**
 * The firing warning rules (x1 over 3 days) of the SLOs of a company at `nowMs`, for the digest: at most `limit` of them by SLO id, and
 * how many more fired. An SLO that cannot be read or evaluated is left out (the burn pass reports it).
 */
export async function sloWarnings(query: Query, orgId: string, minEvents: number, nowMs: number, limit: number): Promise<{ warnings: SloWarning[]; more: number }> {
  const toMs = countedUntil(nowMs);
  const warnings: SloWarning[] = [];
  let more = 0;
  for (const read of await readSlos(query, orgId, BURN_MAX_SLOS)) {
    if (!read.ok) continue;
    let fired: FiringRule[];
    try {
      fired = await firingRules(query, read.slo, WARNING_BURN_RULES, toMs, minEvents);
    } catch (error) {
      if (error instanceof SloError) continue;
      throw error;
    }
    for (const f of fired) {
      if (warnings.length >= limit) more += 1;
      else warnings.push({ sloId: read.slo.id, name: read.slo.name, ruleId: f.rule.id, windowMs: f.rule.windowMs, factor: f.rule.factor, rate: f.rate });
    }
  }
  return { warnings, more };
}

export interface SloBurnJobOptions extends WalkOptions {
  /** The open choices (recipients, minimum sample): the composition passes them, INTERIM_BURN_POLICY until the owner answers. */
  readonly policy: BurnPolicy;
  /** The clock of the decisions; the database clock (SELECT now()) by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

/** The SLO burn alerts of every company: start() after the database is up, stop() before it closes (see README.md). */
export class SloBurnJob {
  readonly #walk: CompanyWalk;

  constructor(options: SloBurnJobOptions) {
    checkBurnPolicy(options.policy);
    const clock = options.clock ?? databaseNow;
    this.#walk = new CompanyWalk('slo_burn', options, async (query, orgId) => burnCompany(query, orgId, options.policy, await clock(query), options.logger));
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
