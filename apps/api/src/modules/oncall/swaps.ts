// Swap requests: the refusals of core/oncall swap.ts as errors of the API, and the outbox rows that tell the people of a swap.
//
// Outbox (BUSINESS_LOGIC: "both are notified"): one row of kind `notify` per notification of core, written in the transaction of the
// change. The payload carries ids, codes and instants only (no names, no addresses), like every outbox payload:
//
//   { v: 1, source: 'oncall_swap', event: 'oncall.swap.requested' | '.accepted' | '.declined' | '.cancelled', userId, requestId,
//     scheduleId, fromUserId, toUserId, startsAt, endsAt }        (instants: epoch ms)
//
// Who is told is core's: requested -> the person asked; accepted -> both; declined -> the person who asked; cancelled -> the person
// asked. The notifier reads these rows since T-340 (apps/worker notifier/oncall); `expired` rows are the worker's own (T-260).
import type { SwapError, SwapNotification, SwapRequest as CoreSwapRequest } from '@dozor/core/oncall';
import type { ErrorCode } from '@dozor/contracts/common';
import { ApiError, FoundationError } from '../../app/index.ts';
import type { OutboxPayload, SwapRecord } from './store.ts';

export const SWAP_SOURCE = 'oncall_swap';

/** A stored request as core reads it. */
export function coreSwapOf(s: SwapRecord): CoreSwapRequest {
  return {
    id: s.id,
    scheduleId: s.scheduleId,
    fromUserId: s.fromUserId,
    toUserId: s.toUserId,
    startsAt: s.startsAt.getTime(),
    endsAt: s.endsAt.getTime(),
    createdAt: s.createdAt.getTime(),
    status: s.status,
    ...(s.decidedAt === null ? {} : { decidedAt: s.decidedAt.getTime() }),
  };
}

export function swapOutboxPayload(n: SwapNotification): OutboxPayload {
  const p = n.params;
  return {
    v: 1,
    source: SWAP_SOURCE,
    event: n.key,
    userId: n.userId,
    requestId: p.requestId,
    scheduleId: p.scheduleId,
    fromUserId: p.fromUserId,
    toUserId: p.toUserId,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
  };
}

const REFUSALS: Readonly<Record<Exclude<SwapError, 'oncall.swap.wrong_schedule'>, readonly [ErrorCode, string, string | undefined]>> = {
  'oncall.swap.invalid_range': ['validation_failed', 'the range is not valid', 'body.ends_at'],
  'oncall.swap.too_long': ['validation_failed', 'the range is too long', 'body.ends_at'],
  'oncall.swap.in_past': ['validation_failed', 'the shift has started already', 'body.starts_at'],
  'oncall.swap.same_user': ['validation_failed', 'a swap with oneself', 'body.to_user_id'],
  'oncall.swap.unknown_user': ['validation_failed', 'the person is not in this schedule', 'body.to_user_id'],
  'oncall.swap.recipient_unavailable': ['invalid_state', 'the person is away in that range', 'body.to_user_id'],
  'oncall.swap.not_your_shift': ['invalid_state', 'the range is not entirely your shift', undefined],
  'oncall.swap.no_effect': ['invalid_state', 'the swap would change nothing', undefined],
  'oncall.swap.same_person_both_layers': ['invalid_state', 'the person would be on both layers at once (Q-40)', undefined],
  'oncall.swap.overlaps_pending': ['conflict', 'another request for this range is pending', undefined],
  'oncall.swap.invalid_schedule': ['invalid_state', 'the schedule cannot be computed', undefined],
  'oncall.swap.not_recipient': ['forbidden', 'only the person asked may accept or decline', undefined],
  'oncall.swap.not_requester': ['forbidden', 'only the person who asked may cancel', undefined],
  'oncall.swap.already_handled': ['invalid_state', 'the request was handled already', undefined],
  'oncall.swap.expired': ['invalid_state', 'the shift has started, the request has expired', undefined],
};

/** A refusal of core; the message starts with its i18n key so that a client can show its own text. */
export function swapRefusal(error: SwapError): ApiError | FoundationError {
  // The API always asks about the schedule of the request; another answer is a defect of the server.
  if (error === 'oncall.swap.wrong_schedule') return new FoundationError('oncall: a swap was checked against another schedule');
  const [code, message, field] = REFUSALS[error];
  return new ApiError(code, `${error}: ${message}`, field === undefined ? {} : { field });
}
