import { closeByRound } from './closing.ts';
import type { Closure } from './closing.ts';
import { evaluateFlapping, invalidFlapField, outcomeInWindow } from './flapping.ts';
import type { FlapParams, UnconfirmedCountsAs } from './flapping.ts';
import { isAckOnResolve } from './fsm.ts';
import type { AckOnResolve } from './fsm.ts';
import { decideFailure, invalidOpenField } from './opening.ts';
import type { FailureContext, FailureOutcome, OpenParams } from './opening.ts';
import { invalidQuorumField, judgeRound } from './quorum.ts';
import type { JudgedRound, QuorumParams, Round } from './quorum.ts';
import { firstInvalid, isBool, isFiniteNumber, isId, isNullOr, MINUTE_MS, oneOf } from './types.ts';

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
  // Recent rounds of the check in this environment, oldest -> newest, without duplicates; the last one is being decided.
  readonly rounds: readonly Round[];
  readonly quorum: QuorumParams;
  readonly flap: FlapParams;
  readonly cursor: RoundCursor;
  readonly params: RoundParams;
}

// Compare-and-set of RoundCursor.lastRoundAt, in the same transaction as the rest of the decision. Zero rows: another worker
// decided a round of this check meanwhile - roll back, reload, decide again (a redelivered round is then "stale").
export interface CursorUpdate {
  readonly checkId: string;
  readonly envId: string;
  readonly expect: number | null;
  readonly set: number;
}

export type RoundOutcome =
  | FailureOutcome
  | { readonly action: 'none'; readonly reason: 'blind' | 'flapping_not_tripped' | 'nothing_open' }
  | {
      readonly action: 'close';
      readonly closed: readonly Closure[];
      // At least one closed record wants a recovery message.
      readonly notifyRecovery: boolean;
      // Open records that could not be closed because the row is corrupt.
      readonly corruptIncidentIds: readonly string[];
    };

export type RoundDecision =
  // Nothing was decided and nothing is consumed. "invalid" has to be reported, the check is not monitored until it is fixed.
  | { readonly status: 'invalid'; readonly field: string }
  | { readonly status: 'stale' }
  // The round (or an older undecided one) is incomplete: decide the round `roundAt` when its last result arrives or at
  // `decideAt`, and after it the newer complete rounds that had to wait for it.
  | { readonly status: 'pending'; readonly roundAt: number; readonly decideAt: number }
  | {
      readonly status: 'decided';
      // "blind" and `misconfigured` are explicit signals for the interface: the check cannot be judged.
      readonly judged: JudgedRound;
      readonly cursor: CursorUpdate;
      readonly outcome: RoundOutcome;
    };

export const MAX_ROUNDS = 1000;
// A round from the future would make every later round stale.
export const MAX_ROUND_SKEW_MS = MINUTE_MS;

function invalidField(input: RoundInput): string | null {
  const { params: p, rounds, cursor, at } = input;
  return (
    firstInvalid([
      ['at', isFiniteNumber(at)],
      ['cursor.lastRoundAt', isNullOr(cursor.lastRoundAt, isFiniteNumber)],
      ['cursor.closedRoundAt', isNullOr(cursor.closedRoundAt, isFiniteNumber)],
      ['rounds', rounds.length >= 1 && rounds.length <= MAX_ROUNDS],
      ['rounds.at', rounds.every((r) => isFiniteNumber(r.at) && r.at <= at + MAX_ROUND_SKEW_MS)],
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

// The only entry point for check results (BUSINESS_LOGIC 4 "Opening" and "Closing"). The newest round gets exactly one
// verdict, and the verdict selects exactly one branch, so a round that confirms the failure cannot close an incident and a
// round that closes cannot open one:
//   fail              -> opens, groups or updates (after the flapping guard), never closes;
//   ok, unconfirmed   -> closes: the failure is not confirmed by the required number of locations (Q-43);
//   blind             -> nothing, and says so.
export function decideRound(input: RoundInput): RoundDecision {
  const { at, rounds, cursor, check } = input;
  const field = invalidField(input);
  const current = rounds[rounds.length - 1];
  if (field !== null || current === undefined) return { status: 'invalid', field: field ?? 'rounds' };
  const last = cursor.lastRoundAt;
  if (last !== null && current.at <= last) return { status: 'stale' };

  const verdicts: { readonly at: number; readonly judged: JudgedRound | null }[] = [];
  for (const r of rounds) {
    const judged = judgeRound(r, at, input.quorum);
    if (judged.status === 'invalid') return { status: 'invalid', field: judged.field };
    const undecided = last === null || r.at > last;
    // Rounds are decided in their order: an older one that is still open may hold the failure or the recovery.
    if (judged.status === 'pending' && undecided) return { status: 'pending', roundAt: r.at, decideAt: judged.decideAt };
    verdicts.push({ at: r.at, judged: judged.status === 'judged' ? judged : null });
  }
  const judged = verdicts[verdicts.length - 1]?.judged;
  if (judged === null || judged === undefined) return { status: 'invalid', field: 'rounds' };

  const decided = (outcome: RoundOutcome): RoundDecision => ({
    status: 'decided',
    judged,
    cursor: { checkId: check.id, envId: check.envId, expect: last, set: current.at },
    outcome,
  });
  switch (judged.verdict) {
    case 'blind':
      return decided({ action: 'none', reason: 'blind' });
    case 'ok':
    case 'unconfirmed':
      return decided(closeByRound(input, current.at));
    case 'fail': {
      const { closedRoundAt } = cursor;
      const counted = verdicts
        .filter((v) => input.params.windowAfterClose === 'keep' || closedRoundAt === null || v.at > closedRoundAt)
        .map((v) => outcomeInWindow(v.judged?.verdict ?? 'blind', input.params.unconfirmedCountsAs));
      if (evaluateFlapping(counted, input.flap).status !== 'tripped') {
        return decided({ action: 'none', reason: 'flapping_not_tripped' });
      }
      const outcome = decideFailure(input, current.at);
      return outcome === null ? { status: 'invalid', field: 'openIncidents' } : decided(outcome);
    }
  }
}
