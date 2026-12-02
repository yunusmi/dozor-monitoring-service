import { closeByRound } from './closing.ts';
import type { Closure } from './closing.ts';
import { evaluateFlapping, invalidFlapField, outcomeInWindow } from './flapping.ts';
import type { FlapParams, UnconfirmedCountsAs } from './flapping.ts';
import { isAckOnResolve } from './fsm.ts';
import type { AckOnResolve } from './fsm.ts';
import { decideFailure, invalidOpenField } from './opening.ts';
import type { FailureContext, FailureOutcome, OpenParams } from './opening.ts';
import { invalidQuorumField, invalidRoundField, judgeRound } from './quorum.ts';
import type { JudgedRound, QuorumParams, Round, RoundVerdict } from './quorum.ts';
import { firstInvalid, isBool, isFiniteNumber, isId, isNullOr, MAX_CLOCK_SKEW_MS, oneOf } from './types.ts';

// Where the engine stands with a check in an environment (one row per check and environment).
export interface RoundCursor {
  // The newest round already decided; null = none yet.
  readonly lastRoundAt: number | null;
  // closed_round_at of the check's most recently closed incident (for windowAfterClose); null = none.
  readonly closedRoundAt: number | null;
}

export interface RoundParams extends OpenParams {
  readonly unconfirmedCountsAs: UnconfirmedCountsAs; // Q-41
  // Q-27: after an incident closes, "restart" ignores the rounds up to the closing one, "keep" lets them count again.
  readonly windowAfterClose: 'restart' | 'keep';
  // Q-31: is recovery sent for records that are closed with the maintenance label.
  readonly recoveryForMaintenance: boolean;
  readonly ackOnResolve: AckOnResolve;
}

export interface RoundInput extends FailureContext {
  // The rounds of the check in this environment, oldest -> newest, without duplicates; the last one is being decided.
  // How many to load: going back from the newest, until the history holds max(flap.n, flap.m) rounds whose stored verdict
  // is not "blind" (a blind round takes no place in the window), and never more than MAX_ROUNDS. Too short a history is
  // visible in RoundDecision.window.
  readonly rounds: readonly Round[];
  readonly quorum: QuorumParams;
  readonly flap: FlapParams;
  readonly cursor: RoundCursor;
  readonly params: RoundParams;
}

// Compare-and-set of RoundCursor.lastRoundAt, in the same transaction as the rest of the decision, together with the
// verdict of the round (Round.verdict). Zero rows: another worker decided a round of this check meanwhile - roll back,
// reload, decide again (a redelivered round is then "stale").
export interface CursorUpdate {
  readonly checkId: string;
  readonly envId: string;
  readonly expect: number | null;
  readonly set: number;
  readonly verdict: RoundVerdict;
}

export type RoundOutcome =
  | FailureOutcome
  | { readonly action: 'none'; readonly reason: 'blind' | 'flapping_not_tripped' | 'nothing_open' }
  | {
      readonly action: 'close';
      readonly closed: readonly Closure[];
      // At least one closed record wants a recovery message.
      readonly notifyRecovery: boolean;
      // Open records that could not be closed because the id or the status of the row is broken.
      readonly corruptIncidentIds: readonly string[];
    };

// Every status is visible to the caller and is meant to be counted: "invalid" must raise an alarm (the check is not
// monitored until the input is fixed), "stale" and "pending" are normal in small numbers and suspicious in large ones.
export type RoundDecision =
  // Nothing was decided and nothing is consumed.
  | { readonly status: 'invalid'; readonly field: string }
  // The round is not newer than the last decided one, or it is decided already.
  | { readonly status: 'stale'; readonly lastRoundAt: number | null }
  // The round (or an older undecided one) is incomplete: decide the round `roundAt` when its last result arrives or at
  // `decideAt`, and after it the newer complete rounds that had to wait for it. decideAt is at most MAX_ROUND_SPAN_MS away.
  | { readonly status: 'pending'; readonly roundAt: number; readonly decideAt: number }
  | {
      readonly status: 'decided';
      // "blind" and `misconfigured` are explicit signals for the interface: the check cannot be judged.
      readonly judged: JudgedRound;
      readonly cursor: CursorUpdate;
      readonly outcome: RoundOutcome;
      // Rounds of the window that are not blind, and how many the flapping window needs.
      readonly window: { readonly counted: number; readonly needed: number };
      // Input that was broken and was worked around instead of stopping the check (a history round that is malformed, a
      // cursor in the future, a bad alert row, a broken escalation gap). To be reported like "invalid", but the decision
      // stands.
      readonly warnings: readonly string[];
    };

export const MAX_ROUNDS = 1000;

function invalidField(input: RoundInput): string | null {
  const { params: p, rounds, cursor, at } = input;
  return (
    firstInvalid([
      ['at', isFiniteNumber(at)],
      ['cursor.lastRoundAt', isNullOr(cursor.lastRoundAt, isFiniteNumber)],
      ['cursor.closedRoundAt', isNullOr(cursor.closedRoundAt, isFiniteNumber)],
      ['rounds', rounds.length >= 1 && rounds.length <= MAX_ROUNDS],
      ['rounds.at', rounds.every((r) => isFiniteNumber(r?.at))],
      ['rounds.order', rounds.every((r, i) => i === 0 || r.at > (rounds[i - 1]?.at ?? Number.POSITIVE_INFINITY))],
      ['check.id', isId(input.check.id)],
      ['check.envId', isId(input.check.envId)],
      ['params.unconfirmedCountsAs', oneOf(p.unconfirmedCountsAs, 'ok', 'skip', 'fail')],
      ['params.windowAfterClose', oneOf(p.windowAfterClose, 'restart', 'keep')],
      ['params.recoveryForMaintenance', isBool(p.recoveryForMaintenance)],
      ['params.ackOnResolve', isAckOnResolve(p.ackOnResolve)],
    ]) ??
    invalidQuorumField(input.quorum) ??
    invalidFlapField(input.flap) ??
    invalidOpenField(input)
  );
}

// An instant on the round clock that lies further in the future than clocks can disagree is broken.
const inFuture = (v: number | null, at: number): boolean => v !== null && v > at + MAX_CLOCK_SKEW_MS;

// The only entry point for check results (BUSINESS_LOGIC 4 "Opening" and "Closing"). The newest round gets exactly one
// verdict, and the verdict selects exactly one branch, so a round that confirms the failure cannot close an incident and a
// round that closes cannot open one:
//   fail              -> opens, groups or updates (after the flapping guard), never closes;
//   ok, unconfirmed   -> closes: the failure is not confirmed by the required number of locations (Q-43, Q-55);
//   blind             -> nothing, and says so.
export function decideRound(input: RoundInput): RoundDecision {
  const { at, rounds, cursor, check, params } = input;
  const field = invalidField(input);
  const current = rounds[rounds.length - 1];
  if (field !== null || current === undefined) return { status: 'invalid', field: field ?? 'rounds' };
  const currentField = invalidRoundField(current);
  if (currentField !== null) return { status: 'invalid', field: currentField };
  if (inFuture(current.at, at)) return { status: 'invalid', field: 'round.at' };
  const warnings: string[] = [];
  // A cursor from the future (a clock that jumped) would make every round stale without a word: it is not trusted, and the
  // compare-and-set still expects the stored value. The cursor then moves back to this round, so an older round may be
  // decided once more; that is idempotent (an open is held by the unique index, a close and a wake by their rows).
  const last = inFuture(cursor.lastRoundAt, at) ? null : cursor.lastRoundAt;
  if (last !== cursor.lastRoundAt) warnings.push('cursor.lastRoundAt is in the future');
  if (current.verdict !== null || (last !== null && current.at <= last)) {
    return { status: 'stale', lastRoundAt: cursor.lastRoundAt };
  }

  const verdicts: { readonly at: number; readonly verdict: RoundVerdict }[] = [];
  for (const [i, r] of rounds.slice(0, -1).entries()) {
    const broken = invalidRoundField(r);
    if (broken !== null) {
      warnings.push(`rounds[${i}]: ${broken}`); // counts as blind
      continue;
    }
    if (r.verdict !== null) {
      verdicts.push({ at: r.at, verdict: r.verdict });
      continue;
    }
    const judged = judgeRound(r, at, input.quorum);
    // Rounds are decided in their order: an older one that is still open may hold the failure or the recovery.
    const undecided = last === null || r.at > last;
    if (judged.status === 'pending' && undecided) return { status: 'pending', roundAt: r.at, decideAt: judged.decideAt };
    if (judged.status === 'judged') verdicts.push({ at: r.at, verdict: judged.verdict });
  }
  const judged = judgeRound(current, at, input.quorum);
  if (judged.status === 'invalid') return { status: 'invalid', field: judged.field };
  if (judged.status === 'pending') return { status: 'pending', roundAt: current.at, decideAt: judged.decideAt };
  verdicts.push({ at: current.at, verdict: judged.verdict });

  const closedRoundAt = inFuture(cursor.closedRoundAt, at) ? null : cursor.closedRoundAt;
  if (closedRoundAt !== cursor.closedRoundAt) warnings.push('cursor.closedRoundAt is in the future');
  const counted = verdicts
    .filter((v) => params.windowAfterClose === 'keep' || closedRoundAt === null || v.at > closedRoundAt)
    .map((v) => outcomeInWindow(v.verdict, params.unconfirmedCountsAs));
  const window = {
    counted: counted.filter((o) => o !== 'no_data').length,
    needed: input.flap.window === 'lastM' ? input.flap.m : input.flap.n,
  };
  const decided = (outcome: RoundOutcome, more: readonly string[] = []): RoundDecision => ({
    status: 'decided',
    judged,
    cursor: { checkId: check.id, envId: check.envId, expect: cursor.lastRoundAt, set: current.at, verdict: judged.verdict },
    outcome,
    window,
    warnings: [...warnings, ...more],
  });
  switch (judged.verdict) {
    case 'blind':
      return decided({ action: 'none', reason: 'blind' });
    case 'ok':
    case 'unconfirmed':
      return decided(closeByRound(input, current.at));
    case 'fail': {
      if (evaluateFlapping(counted, input.flap).status !== 'tripped') {
        return decided({ action: 'none', reason: 'flapping_not_tripped' });
      }
      const failure = decideFailure(input, current.at);
      return 'invalid' in failure ? { status: 'invalid', field: failure.invalid } : decided(failure.outcome, failure.warnings);
    }
  }
}
