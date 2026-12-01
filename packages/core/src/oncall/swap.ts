import { finalTimeline } from './schedule.ts';
import type { Override, Schedule } from './types.ts';

export type SwapStatus = 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';

export interface SwapRequest {
  readonly id: string;
  readonly scheduleId: string;
  /** The person who gives the shift away. */
  readonly fromUserId: string;
  /** The person asked to take it. */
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
  | 'oncall.swap.not_your_shift'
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
  | { readonly ok: true; readonly request: SwapRequest; /** Store it; it makes the final timeline show the assignee. */ readonly override: Override; readonly notify: readonly SwapNotification[] }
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

function members(s: Schedule): Set<string> {
  return new Set(s.layers.flatMap((l) => l.members));
}

/** The whole interval must belong to the requester in the final timeline (overrides included). */
function ownsInterval(s: Schedule, userId: string, from: number, to: number): boolean {
  return finalTimeline(s, from, to).every((g) => g.userId === userId);
}

export function createSwapRequest(s: Schedule, input: NewSwap, existing: readonly SwapRequest[], now: number): SwapResult {
  if (!(input.endsAt > input.startsAt)) return { ok: false, error: 'oncall.swap.invalid_range' };
  if (input.startsAt < now) return { ok: false, error: 'oncall.swap.in_past' };
  if (input.fromUserId === input.toUserId) return { ok: false, error: 'oncall.swap.same_user' };
  const known = members(s);
  if (!known.has(input.fromUserId) || !known.has(input.toUserId)) return { ok: false, error: 'oncall.swap.unknown_user' };
  if (!ownsInterval(s, input.fromUserId, input.startsAt, input.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  const clash = existing.some((r) => r.scheduleId === s.id && r.status === 'pending' && r.startsAt < input.endsAt && input.startsAt < r.endsAt);
  if (clash) return { ok: false, error: 'oncall.swap.overlaps_pending' };
  const request: SwapRequest = { ...input, scheduleId: s.id, createdAt: now, status: 'pending' };
  return { ok: true, request, notify: [note(request, request.toUserId, 'oncall.swap.requested')] };
}

function decide(req: SwapRequest, status: SwapStatus, now: number): SwapRequest {
  return { ...req, status, decidedAt: now };
}

/** Accepting turns the request into an override and tells both people. The shift is re-checked: the schedule may have changed. */
export function acceptSwap(s: Schedule, req: SwapRequest, actorId: string, now: number): AcceptResult {
  if (req.scheduleId !== s.id) return { ok: false, error: 'oncall.swap.wrong_schedule' };
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  if (req.startsAt < now) return { ok: false, error: 'oncall.swap.expired' };
  if (!ownsInterval(s, req.fromUserId, req.startsAt, req.endsAt)) return { ok: false, error: 'oncall.swap.not_your_shift' };
  const request = decide(req, 'accepted', now);
  return {
    ok: true,
    request,
    override: { id: `swap:${req.id}`, userId: req.toUserId, startsAt: req.startsAt, endsAt: req.endsAt, createdBy: actorId },
    notify: [note(request, req.fromUserId, 'oncall.swap.accepted'), note(request, req.toUserId, 'oncall.swap.accepted')],
  };
}

export function declineSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.toUserId) return { ok: false, error: 'oncall.swap.not_recipient' };
  const request = decide(req, 'declined', now);
  return { ok: true, request, notify: [note(request, req.fromUserId, 'oncall.swap.declined')] };
}

export function cancelSwap(req: SwapRequest, actorId: string, now: number): SwapResult {
  if (req.status !== 'pending') return { ok: false, error: 'oncall.swap.already_handled' };
  if (actorId !== req.fromUserId) return { ok: false, error: 'oncall.swap.not_requester' };
  const request = decide(req, 'cancelled', now);
  return { ok: true, request, notify: [note(request, req.toUserId, 'oncall.swap.cancelled')] };
}

/** Pending requests whose shift has already started can no longer be accepted: they become expired. */
export function expireSwapRequests(reqs: readonly SwapRequest[], now: number): { readonly expired: readonly SwapRequest[]; readonly notify: readonly SwapNotification[] } {
  const expired = reqs.filter((r) => r.status === 'pending' && r.startsAt < now).map((r) => decide(r, 'expired', now));
  return { expired, notify: expired.map((r) => note(r, r.fromUserId, 'oncall.swap.expired')) };
}
