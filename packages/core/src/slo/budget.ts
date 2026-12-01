// Error budget arithmetic. Targets are integers in units of 0.001% (99.5% = 99500, 100% = 100000), durations are
// integer milliseconds, so budgets and verdict edges are exact: no float comparison decides a verdict.

/** 100% expressed in target units (0.001%). */
export const TARGET_SCALE = 100_000;
const MS_PER_DAY = 86_400_000;
// ms of budget per target unit per day: MS_PER_DAY / TARGET_SCALE
const MS_PER_UNIT_DAY = MS_PER_DAY / TARGET_SCALE;

export type BudgetVerdict = 'normal' | 'warning' | 'exhausted';

export interface ErrorBudget {
  readonly budgetMs: number;
  readonly usedMs: number;
  /** Never negative. */
  readonly leftMs: number;
  /** How far the budget is overspent; 0 while something is left. */
  readonly overMs: number;
  /** Share of the budget left, 0..1 (0 when exhausted). For display; the verdict never uses it. */
  readonly leftShare: number;
  readonly verdict: BudgetVerdict;
}

export function assertTarget(targetMilli: number): void {
  if (!Number.isInteger(targetMilli) || targetMilli < 0 || targetMilli > TARGET_SCALE) {
    throw new RangeError(`target must be an integer of 0.001% in 0..${TARGET_SCALE}`);
  }
}

/** (1 - target) * window, exact. 99.5% over 30 days = 12_960_000 ms = 216 min. */
export function budgetMsFor(targetMilli: number, windowDays: number): number {
  assertTarget(targetMilli);
  if (!Number.isInteger(windowDays) || windowDays <= 0) throw new RangeError('windowDays must be a positive integer');
  return windowDays * MS_PER_UNIT_DAY * (TARGET_SCALE - targetMilli);
}

/**
 * Verdict on two numbers in the same unit. exhausted: nothing left (also a zero budget, i.e. a 100% target);
 * warning: strictly less than 20% left (exactly 20% is still normal); otherwise normal.
 * left < 20% of budget  <=>  (budget - used) * 5 < budget, an exact comparison for integers.
 */
function judge(budget: number, used: number): { verdict: BudgetVerdict; leftShare: number } {
  if (!(used >= 0) || !Number.isFinite(used)) throw new RangeError('used must be a finite number >= 0');
  if (used >= budget) return { verdict: 'exhausted', leftShare: 0 };
  const verdict: BudgetVerdict = (budget - used) * 5 < budget ? 'warning' : 'normal';
  return { verdict, leftShare: (budget - used) / budget };
}

/** Budget state from the downtime spent inside the window. */
export function errorBudget(input: { targetMilli: number; windowDays: number; usedMs: number }): ErrorBudget {
  const budgetMs = budgetMsFor(input.targetMilli, input.windowDays);
  const { verdict, leftShare } = judge(budgetMs, input.usedMs);
  return {
    budgetMs,
    usedMs: input.usedMs,
    leftMs: Math.max(0, budgetMs - input.usedMs),
    overMs: Math.max(0, input.usedMs - budgetMs),
    leftShare,
    verdict,
  };
}

export type CountBudget =
  | { readonly status: 'no_data' }
  | {
      readonly status: 'ok';
      /** Failures the target allows for `total` events. */
      readonly budgetEvents: number;
      readonly badEvents: number;
      readonly leftShare: number;
      readonly verdict: BudgetVerdict;
    };

/** Budget state when the SLI is a count of events (checks or requests). No events is "no data", never a verdict. */
export function errorBudgetFromCounts(input: { targetMilli: number; good: number; total: number }): CountBudget {
  assertTarget(input.targetMilli);
  const { good, total } = input;
  if (!Number.isInteger(good) || !Number.isInteger(total) || good < 0 || good > total) {
    throw new RangeError('good and total must be integers with 0 <= good <= total');
  }
  if (total === 0) return { status: 'no_data' };
  const bad = total - good;
  // scaled by TARGET_SCALE to stay in integers
  const { verdict, leftShare } = judge(total * (TARGET_SCALE - input.targetMilli), bad * TARGET_SCALE);
  return {
    status: 'ok',
    budgetEvents: (total * (TARGET_SCALE - input.targetMilli)) / TARGET_SCALE,
    badEvents: bad,
    leftShare,
    verdict,
  };
}
