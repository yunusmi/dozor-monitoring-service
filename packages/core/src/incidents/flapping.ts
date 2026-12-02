import { isCount, oneOf } from './types.ts';
import type { RoundVerdict, RunOutcome } from './quorum.ts';

// Q-04 is open: "N of the last M" (lastM) or "N failures in a row" (consecutive). The caller must choose.
export type FlapWindow = 'lastM' | 'consecutive';

// Q-41: an unconfirmed failure takes a place in the window as a success, takes no place, or counts as a failure.
export type UnconfirmedCountsAs = 'ok' | 'skip' | 'fail';

export interface FlapParams {
  readonly n: number;
  readonly m: number;
  readonly window: FlapWindow;
}

export type FlapResult =
  | { readonly status: 'tripped' | 'not_tripped'; readonly failures: number; readonly considered: number }
  | { readonly status: 'invalid_params' };

export function invalidFlapField(p: FlapParams): string | null {
  if (!isCount(p.n, 1)) return 'flap.n';
  if (!isCount(p.m, p.n)) return 'flap.m';
  return oneOf(p.window, 'lastM', 'consecutive') ? null : 'flap.window';
}

// A blind round is neither a failure nor a success.
export function outcomeInWindow(verdict: RoundVerdict, unconfirmedCountsAs: UnconfirmedCountsAs): RunOutcome {
  if (verdict === 'unconfirmed') return unconfirmedCountsAs === 'skip' ? 'no_data' : unconfirmedCountsAs;
  return verdict === 'blind' ? 'no_data' : verdict;
}

// `outcomes` is one outcome per round, ordered oldest -> newest.
// no_data is dropped first: it is neither a failure nor a success, and it does not occupy a place in the window.
export function evaluateFlapping(outcomes: readonly RunOutcome[], params: FlapParams): FlapResult {
  if (invalidFlapField(params) !== null) return { status: 'invalid_params' };
  const { n, m, window } = params;
  const recent = outcomes.filter((o) => o !== 'no_data').slice(window === 'lastM' ? -m : -n);
  const failures = recent.filter((o) => o === 'fail').length;
  return { status: failures >= n ? 'tripped' : 'not_tripped', failures, considered: recent.length };
}
