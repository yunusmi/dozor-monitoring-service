import { finalTimeline } from './schedule.ts';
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
  | 'oncall.swap.in_past'
  | 'oncall.swap.same_user'
  | 'oncall.swap.unknown_user'
  | 'oncall.swap.recipient_unavailable'
  | 'oncall.swap.not_your_shift'
  | 'oncall.swap.no_effect'
  | 'oncall.swap.overlaps_pending'
  | 'oncall.swap.wrong_schedule'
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
      /** Store it in the same transaction as the request status. It always wins over older overrides (see schedule.ts). */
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

/** Whoever holds the whole interval in the final timeline (overrides included) may give it away. */
function ownsInterval(s: Schedule, userId: string, from: number, to: number): boolean {
  return finalTimeline(s, from, to).every((g) => g.userId === userId);
}

/** The recipient must be a member and free (no vacation overlapping the interval). Rechecked on accept. */
function recipientProblem(s: Schedule, userId: string, from: number, to: number): SwapError | null {
  if (!s.layers.some((l) => l.members.includes(userId))) return 'oncall.swap.unknown_user';
  const away = s.vacations.some((v) => v.userId === userId && v.startsAt < to && from < v.endsAt);
  return away ? 'oncall.swap.recipient_unavailable' : null;
}

export function createSwapRequest(s: Schedule, input: NewSwap, existing: readonly SwapRequest[], now: number): SwapResult {
  if (!(input.endsAt > input.startsAt)) return { ok: false, error: 'oncall.swap.invalid_range' };
  if (input.startsAt < now) return { ok: false, error: 'oncall.swap.in_past' };
  if (input.fromUserId === input.toUserId) return { ok: false, error: 'oncall.swap.same_user' };
  const bad = recipientProblem(s, input.toUserId, input.startsAt, input.endsAt);
  if (bad) return { ok: false, error: bad };
  if (!ownsInterval(s, input.fromUserId, input.startsAt, input.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  // A pending request whose shift has already started can never be accepted: it does not block a new one.
  const clash = existing.some((r) => r.scheduleId === s.id && r.status === 'pending' && r.startsAt >= now && r.startsAt < input.endsAt && input.startsAt < r.endsAt);
  if (clash) return { ok: false, error: 'oncall.swap.overlaps_pending' };
  const request: SwapRequest = { ...input, scheduleId: s.id, createdAt: now, status: 'pending' };
  return { ok: true, request, notify: [note(request, request.toUserId, 'oncall.swap.requested')] };
}

function decide(req: SwapRequest, status: SwapStatus, now: number): SwapRequest {
  return { ...req, status, decidedAt: now };
}

/**
 * Accepting turns the request into an override and tells both people. Everything is rechecked against the current
 * schedule (the holder, the recipient's membership and vacation), and the result is verified: the final timeline
 * with the new override must give the whole interval to the recipient, otherwise the accept is refused.
 */
export function acceptSwap(s: Schedule, req: SwapRequest, actorId: string, now: number): AcceptResult {
  if (req.scheduleId !== s.id) return { ok: false, error: 'oncall.swap.wrong_schedule' };
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const bad = recipientProblem(s, req.toUserId, req.startsAt, req.endsAt);
  if (bad) return { ok: false, error: bad };
  if (!ownsInterval(s, req.fromUserId, req.startsAt, req.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  const override: Override = { id: `swap:${req.id}`, kind: 'swap', createdAt: now, userId: req.toUserId, startsAt: req.startsAt, endsAt: req.endsAt, createdBy: actorId };
  const after = finalTimeline({ ...s, overrides: [...s.overrides, override] }, req.startsAt, req.endsAt);
  if (!after.every((g) => g.userId === req.toUserId)) return { ok: false, error: 'oncall.swap.no_effect' };
  const request = decide(req, 'accepted', now);
  return { ok: true, request, override, notify: [note(request, req.fromUserId, 'oncall.swap.accepted'), note(request, req.toUserId, 'oncall.swap.accepted')] };
}

/** A pending request whose shift has started is expired (see expireSwapRequests), not declinable. */
export function declineSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const request = decide(req, 'declined', now);
  return { ok: true, request, notify: [note(request, req.fromUserId, 'oncall.swap.declined')] };
}

export function cancelSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.fromUserId) return { ok: false, error: 'oncall.swap.not_requester' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  const request = decide(req, 'cancelled', now);
  return { ok: true, request, notify: [note(request, req.toUserId, 'oncall.swap.cancelled')] };
}

/** Pending requests whose shift has already started can no longer be accepted: they become expired. */
export function expireSwapRequests(reqs: readonly SwapRequest[], now: number): { readonly expired: readonly SwapRequest[]; readonly notify: readonly SwapNotification[] } {
  const expired = reqs.filter((r) => r.status === 'pending' && r.startsAt < now).map((r) => decide(r, 'expired', now));
  return { expired, notify: expired.map((r) => note(r, r.fromUserId, 'oncall.swap.expired')) };
}
