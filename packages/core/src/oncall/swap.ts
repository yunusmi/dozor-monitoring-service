import { MAX_RANGE_MS, assertInstant, isSpan, list, scheduleConfigProblems, usableVacation } from './config.ts';
import { finalTimeline, sameInBothLayers } from './schedule.ts';
import type { Override, Schedule } from './types.ts';

export type SwapStatus = 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';

export interface SwapRequest {
  readonly id: string;
  readonly scheduleId: string;
  /** The person who gives the shift away (the holder of the interval: a member or an override holder). */
  readonly fromUserId: string;
  /** The person asked to take it; must be a member of the schedule. */
  readonly toUserId: string;
  readonly startsAt: number;
  readonly endsAt: number;
  readonly createdAt: number;
  readonly status: SwapStatus;
  readonly decidedAt?: number;
}

/** i18n keys; the caller renders them. */
export type SwapError =
  | 'oncall.swap.invalid_range'
  | 'oncall.swap.too_long'
  | 'oncall.swap.in_past'
  | 'oncall.swap.same_user'
  | 'oncall.swap.unknown_user'
  | 'oncall.swap.recipient_unavailable'
  | 'oncall.swap.not_your_shift'
  | 'oncall.swap.no_effect'
  | 'oncall.swap.same_person_both_layers'
  | 'oncall.swap.overlaps_pending'
  | 'oncall.swap.wrong_schedule'
  | 'oncall.swap.invalid_schedule'
  | 'oncall.swap.not_recipient'
  | 'oncall.swap.not_requester'
  | 'oncall.swap.already_handled'
  | 'oncall.swap.expired';

export interface SwapNotification {
  readonly userId: string;
  readonly key: 'oncall.swap.requested' | 'oncall.swap.accepted' | 'oncall.swap.declined' | 'oncall.swap.cancelled' | 'oncall.swap.expired';
  readonly params: { readonly requestId: string; readonly scheduleId: string; readonly fromUserId: string; readonly toUserId: string; readonly startsAt: number; readonly endsAt: number };
}

export type SwapResult =
  | { readonly ok: true; readonly request: SwapRequest; readonly notify: readonly SwapNotification[] }
  | { readonly ok: false; readonly error: SwapError };

export type AcceptResult =
  | {
      readonly ok: true;
      readonly request: SwapRequest;
      /** Store it in the same transaction as the request status. It wins over every override created earlier (Q-44, see schedule.ts). */
      readonly override: Override;
      readonly notify: readonly SwapNotification[];
    }
  | { readonly ok: false; readonly error: SwapError };

export interface NewSwap {
  readonly id: string;
  readonly fromUserId: string;
  readonly toUserId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

function note(req: SwapRequest, userId: string, key: SwapNotification['key']): SwapNotification {
  const { id: requestId, scheduleId, fromUserId, toUserId, startsAt, endsAt } = req;
  return { userId, key, params: { requestId, scheduleId, fromUserId, toUserId, startsAt, endsAt } };
}

/** Stored requests and new ones alike: the engine is never asked about an interval that is malformed or longer than it computes. */
function rangeProblem(r: { readonly startsAt: number; readonly endsAt: number }): SwapError | null {
  if (!isSpan(r)) return 'oncall.swap.invalid_range';
  return r.endsAt - r.startsAt > MAX_RANGE_MS ? 'oncall.swap.too_long' : null;
}

/** Whoever holds the whole interval in the final timeline (overrides included) may give it away. */
function ownsInterval(s: Schedule, userId: string, from: number, to: number): boolean {
  return finalTimeline(s, from, to).every((g) => g.userId === userId);
}

/** The schedule must be computable and the recipient a free member (no vacation overlapping the interval). Rechecked on accept. */
function recipientProblem(s: Schedule, userId: string, from: number, to: number): SwapError | null {
  if (scheduleConfigProblems(s).length > 0) return 'oncall.swap.invalid_schedule';
  if (!list(s.layers).some((l) => list(l.members).includes(userId))) return 'oncall.swap.unknown_user';
  const away = list(s.vacations).some((v) => usableVacation(v) && v.userId === userId && v.startsAt < to && from < v.endsAt);
  return away ? 'oncall.swap.recipient_unavailable' : null;
}

/**
 * The schedule with the override of the swap, checked: the final timeline must give the whole interval to the recipient,
 * and no moment of it may put them on both layers when the schedule forbids that.
 */
function outcomeProblem(s: Schedule, override: Override): SwapError | null {
  const { startsAt, endsAt, userId } = override;
  const after: Schedule = { ...s, overrides: [...list(s.overrides), override] };
  if (!finalTimeline(after, startsAt, endsAt).every((g) => g.userId === userId)) return 'oncall.swap.no_effect';
  return s.rules.samePersonBothLayers === 'forbid' && sameInBothLayers(after, startsAt, endsAt).length > 0 ? 'oncall.swap.same_person_both_layers' : null;
}

function overrideOf(req: SwapRequest, now: number): Override {
  return { id: `swap:${req.id}`, kind: 'swap', createdAt: now, userId: req.toUserId, startsAt: req.startsAt, endsAt: req.endsAt, createdBy: req.toUserId };
}

export function createSwapRequest(s: Schedule, input: NewSwap, existing: readonly SwapRequest[], now: number): SwapResult {
  assertInstant(now, 'now');
  const wrong = rangeProblem(input);
  if (wrong) return { ok: false, error: wrong };
  if (input.startsAt < now) return { ok: false, error: 'oncall.swap.in_past' };
  if (input.fromUserId === input.toUserId) return { ok: false, error: 'oncall.swap.same_user' };
  const bad = recipientProblem(s, input.toUserId, input.startsAt, input.endsAt);
  if (bad) return { ok: false, error: bad };
  if (!ownsInterval(s, input.fromUserId, input.startsAt, input.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  // A pending request whose shift has already started can never be accepted: it does not block a new one.
  const clash = existing.some((r) => r.scheduleId === s.id && r.status === 'pending' && r.startsAt >= now && r.startsAt < input.endsAt && input.startsAt < r.endsAt);
  if (clash) return { ok: false, error: 'oncall.swap.overlaps_pending' };
  const { id, fromUserId, toUserId, startsAt, endsAt } = input;
  const request: SwapRequest = { id, fromUserId, toUserId, startsAt, endsAt, scheduleId: s.id, createdAt: now, status: 'pending' };
  const useless = outcomeProblem(s, overrideOf(request, now));
  if (useless) return { ok: false, error: useless };
  return { ok: true, request, notify: [note(request, request.toUserId, 'oncall.swap.requested')] };
}

function decide(req: SwapRequest, status: SwapStatus, now: number): SwapRequest {
  return { ...req, status, decidedAt: now };
}

/**
 * Accepting turns the request into an override and tells both people. Everything is rechecked against the current
 * schedule (the holder, the recipient's membership and vacation), and the result is verified: the final timeline
 * with the new override must give the whole interval to the recipient, otherwise the accept is refused ('no_effect',
 * e.g. an override of the same or a later instant, written by a machine whose clock is ahead).
 * A redelivered accept whose override is already stored is 'already_handled'.
 */
export function acceptSwap(s: Schedule, req: SwapRequest, actorId: string, now: number): AcceptResult {
  assertInstant(now, 'now');
  if (req.scheduleId !== s.id) return { ok: false, error: 'oncall.swap.wrong_schedule' };
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  const wrong = rangeProblem(req);
  if (wrong) return { ok: false, error: wrong };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const override = overrideOf(req, now);
  if (list(s.overrides).some((o) => o.id === override.id)) return { ok: false, error: 'oncall.swap.already_handled' };
  const bad = recipientProblem(s, req.toUserId, req.startsAt, req.endsAt);
  if (bad) return { ok: false, error: bad };
  if (!ownsInterval(s, req.fromUserId, req.startsAt, req.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  const useless = outcomeProblem(s, override);
  if (useless) return { ok: false, error: useless };
  const request = decide(req, 'accepted', now);
  return { ok: true, request, override, notify: [note(request, req.fromUserId, 'oncall.swap.accepted'), note(request, req.toUserId, 'oncall.swap.accepted')] };
}

/** A pending request whose shift has started is expired (see expireSwapRequests), not declinable. */
export function declineSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  assertInstant(now, 'now');
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  if (!isSpan(req)) return { ok: false, error: 'oncall.swap.invalid_range' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const request = decide(req, 'declined', now);
  return { ok: true, request, notify: [note(request, req.fromUserId, 'oncall.swap.declined')] };
}

export function cancelSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  assertInstant(now, 'now');
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.fromUserId) return { ok: false, error: 'oncall.swap.not_requester' };
  if (!isSpan(req)) return { ok: false, error: 'oncall.swap.invalid_range' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const request = decide(req, 'cancelled', now);
  return { ok: true, request, notify: [note(request, req.toUserId, 'oncall.swap.cancelled')] };
}

/** Pending requests that can no longer be accepted (the shift has started, or the interval is malformed) become expired. */
export function expireSwapRequests(reqs: readonly SwapRequest[], now: number): { readonly expired: readonly SwapRequest[]; readonly notify: readonly SwapNotification[] } {
  assertInstant(now, 'now');
  const expired = reqs.filter((r) => r.status === 'pending' && (!isSpan(r) || r.startsAt < now)).map((r) => decide(r, 'expired', now));
  return { expired, notify: expired.map((r) => note(r, r.fromUserId, 'oncall.swap.expired')) };
}
