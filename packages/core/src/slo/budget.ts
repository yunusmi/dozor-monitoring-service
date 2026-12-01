// Error budget arithmetic. Targets are integers in units of 0.001% (99.5% = 99500), durations are integer
// milliseconds and counters are safe integers, so budgets and verdict edges are exact: no float comparison
// decides a verdict.
//
// A 100% target is rejected everywhere (it has no budget; DATA_MODEL numeric(5,3) cannot even store it). Open: Q-37.

import { assertCounts, assertFinite, invalid, SloError } from './errors.ts';

/** 100% expressed in target units (0.001%). */
export const TARGET_SCALE = 100_000;
const MS_PER_DAY = 86_400_000;
// ms of budget per target unit per day: MS_PER_DAY / TARGET_SCALE
const MS_PER_UNIT_DAY = MS_PER_DAY / TARGET_SCALE;

export type BudgetVerdict = 'normal' | 'warning' | 'exhausted';

export function assertTarget(targetMilli: number): void {
  if (targetMilli === TARGET_SCALE) throw new SloError('target_without_budget', 'a 100% target has no error budget');
  if (!Number.isInteger(targetMilli) || targetMilli < 0 || targetMilli > TARGET_SCALE) {
    throw invalid(`target must be an integer of 0.001% in 0..${TARGET_SCALE - 1}`);
  }
}

/** numeric(5,3) text ("99.500", "99.5", "99") to units of 0.001% without floats. */
export function parseTargetMilli(text: string): number {
  const m = /^(\d{1,2})(?:\.(\d{1,3}))?$/.exec(text);
  if (!m) throw invalid(`invalid target "${text}", expected numeric(5,3)`);
  const milli = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
  assertTarget(milli);
  return milli;
}

/** Units of 0.001% back to numeric(5,3) text: 99500 -> "99.500". */
export function formatTargetMilli(targetMilli: number): string {
  assertTarget(targetMilli);
  return `${Math.floor(targetMilli / 1000)}.${String(targetMilli % 1000).padStart(3, '0')}`;
}

/** (1 - target) * window, exact. 99.5% over 30 days = 12_960_000 ms = 216 min. */
export function budgetMsFor(targetMilli: number, windowDays: number): number {
  assertTarget(targetMilli);
  if (!Number.isInteger(windowDays) || windowDays <= 0 || windowDays > 3660) throw invalid('windowDays must be an integer in 1..3660');
  return windowDays * MS_PER_UNIT_DAY * (TARGET_SCALE - targetMilli);
}

/**
 * Verdict on two non-negative integers of one unit. exhausted: nothing left; warning: strictly less than 20% left
 * (exactly 20% is still normal); otherwise normal. left < 20%  <=>  (budget - used) * 5 < budget.
 */
function judgeBig(budget: bigint, used: bigint): { verdict: BudgetVerdict; leftShare: number } {
  if (used >= budget) return { verdict: 'exhausted', leftShare: 0 };
  const verdict: BudgetVerdict = (budget - used) * 5n < budget ? 'warning' : 'normal';
  return { verdict, leftShare: Number(budget - used) / Number(budget) };
}

export type ErrorBudget =
  | { readonly status: 'no_data' }
  | {
      readonly status: 'ok';
      readonly budgetMs: number;
      /** Downtime to a microsecond; from counts, whole ms. */
      readonly usedMs: number;
      /** Never negative; 0 exactly when the verdict is exhausted. */
      readonly leftMs: number;
      /** How far the budget is overspent; 0 while something is left. */
      readonly overMs: number;
      /** Share of the budget left, 0..1 (0 when exhausted). For display; the verdict never uses it. */
      readonly leftShare: number;
      readonly verdict: BudgetVerdict;
      /** Observed time / window; null when the source was counts and not time. */
      readonly coverageShare: number | null;
    };

/**
 * Budget state from the downtime spent inside the window. `observedMs` is how much of the window had data at all:
 * 0 means "no data" (never a full budget), less than the window is reported in `coverageShare`.
 * The verdict compares downtime with the budget of the whole window.
 */
export function errorBudget(input: { targetMilli: number; windowDays: number; usedMs: number; observedMs: number }): ErrorBudget {
  const budgetMs = budgetMsFor(input.targetMilli, input.windowDays);
  const { usedMs, observedMs } = input;
  assertFinite(usedMs, 'usedMs');
  assertFinite(observedMs, 'observedMs');
  const windowMs = input.windowDays * MS_PER_DAY;
  if (usedMs < 0 || observedMs < 0 || observedMs > windowMs) throw invalid('0 <= usedMs and 0 <= observedMs <= window');
  if (usedMs > observedMs) throw invalid('usedMs cannot exceed observedMs');
  if (observedMs === 0) return { status: 'no_data' };
  // downtime may be fractional: scale by 1000 to compare as integers (exact to a microsecond)
  const usedUs = Math.round(usedMs * 1000);
  const { verdict, leftShare } = judgeBig(BigInt(budgetMs) * 1000n, BigInt(usedUs));
  // the amounts come from the same rounded value as the verdict, so they cannot contradict it
  const diffUs = budgetMs * 1000 - usedUs;
  return {
    status: 'ok',
    budgetMs,
    usedMs: usedUs / 1000,
    leftMs: Math.max(0, diffUs) / 1000,
    overMs: Math.max(0, -diffUs) / 1000,
    leftShare,
    verdict,
    coverageShare: observedMs / windowMs,
  };
}

/**
 * Budget state when the SLI is a count of events (checks or requests): the failed share of events is taken as the
 * share of the window spent. No events is "no data", never a verdict. Exact for counters up to 2^53.
 */
export function errorBudgetFromCounts(input: { targetMilli: number; windowDays: number; good: number; total: number }): ErrorBudget {
  const budgetMs = budgetMsFor(input.targetMilli, input.windowDays);
  const { good, total } = input;
  assertCounts(good, total);
  if (total === 0) return { status: 'no_data' };
  const bad = total - good;
  const { verdict, leftShare } = judgeBig(
    BigInt(total) * BigInt(TARGET_SCALE - input.targetMilli),
    BigInt(bad) * BigInt(TARGET_SCALE),
  );
  // the exact amount left in ms is diff / total. Whole ms are rounded towards the verdict: never 0 while something is
  // left, never 20% of the budget or more on a warning, never less than that when normal.
  const n = BigInt(total);
  const diff = BigInt(budgetMs) * n - BigInt(bad) * BigInt(input.windowDays * MS_PER_DAY);
  let leftMs = 0;
  let overMs = 0;
  if (verdict === 'exhausted') overMs = Number((-diff + n - 1n) / n);
  else if (verdict === 'warning') leftMs = Math.max(1, Number(diff / n));
  else leftMs = Number((diff + n - 1n) / n);
  return {
    status: 'ok',
    budgetMs,
    usedMs: budgetMs - leftMs + overMs,
    leftMs,
    overMs,
    leftShare,
    verdict,
    coverageShare: null,
  };
}

export type BudgetMinutes =
  | { readonly status: 'no_data' }
  | {
      readonly status: 'ok';
      readonly budgetMin: number;
      readonly usedMin: number;
      /** left_pct of API.md, 0..100. */
      readonly leftPct: number;
      readonly verdict: BudgetVerdict;
      readonly coverageShare: number | null;
    };

/** The numbers of GET /slos/{id}/budget: budget_min, used_min, left_pct. */
export function budgetMinutes(b: ErrorBudget): BudgetMinutes {
  if (b.status === 'no_data') return b;
  return {
    status: 'ok',
    budgetMin: b.budgetMs / 60_000,
    usedMin: b.usedMs / 60_000,
    leftPct: b.leftShare * 100,
    verdict: b.verdict,
    coverageShare: b.coverageShare,
  };
}
