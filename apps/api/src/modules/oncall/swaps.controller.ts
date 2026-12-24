// Swap requests after they were made (T-261): the person asked declines, the person who asked cancels, and a person lists their own
// requests. Who may do what is core's (declineSwap, cancelSwap): only the person asked declines, only the person who asked cancels, and
// only while the request is pending and its shift has not started. Nobody else may, an admin neither (owner question, see README).
// Declining is `swaps.accept` like accepting (Q-58, T-469): the person asked declines also when limited to some environments; any
// other limited member is refused as before (refuseLimitedOutsider). Cancelling stays `schedules.manage`.
// Making and accepting a request are in schedules.controller.ts: they change the schedule; declining and cancelling do not.
import { Controller, Inject } from '@nestjs/common';
import { cancelSwap, declineSwap, type SwapResult } from '@dozor/core/oncall';
import { meSwapRequests, swapRequestsCancel, swapRequestsDecline } from '@dozor/contracts/oncall';
import { Ctx, decodeCursor, type Member, type RequestContext, Route, toPage } from '../../app/index.ts';
import { memberOf, notFound, refuseLimitedOutsider, tenantOf, viewed } from './access.ts';
import { swapAnswer } from './rules.ts';
import type { OnCallStore, SwapRecord, Tenant } from './store.ts';
import { coreSwapOf, swapOutboxPayload, swapRefusal } from './swaps.ts';
import { ONCALL_STORE } from './tokens.ts';

type Close = {
  readonly status: 'declined' | 'cancelled';
  readonly decide: (req: ReturnType<typeof coreSwapOf>, actorId: string, now: number) => SwapResult;
  /** The person who may act on the request: the person asked declines, the person who asked cancels. */
  readonly party: (req: SwapRecord) => string;
};

const DECLINE: Close = { status: 'declined', decide: declineSwap, party: (r) => r.toUserId };
const CANCEL: Close = { status: 'cancelled', decide: cancelSwap, party: (r) => r.fromUserId };

@Controller()
export class SwapsController {
  constructor(@Inject(ONCALL_STORE) private readonly store: OnCallStore) {}

  @Route(swapRequestsDecline)
  async decline(@Ctx() ctx: RequestContext<typeof swapRequestsDecline>): Promise<unknown> {
    return this.#close(ctx, tenantOf(ctx), memberOf(ctx), ctx.params.id, DECLINE);
  }

  @Route(swapRequestsCancel)
  async cancel(@Ctx() ctx: RequestContext<typeof swapRequestsCancel>): Promise<unknown> {
    return this.#close(ctx, tenantOf(ctx), memberOf(ctx), ctx.params.id, CANCEL);
  }

  @Route(meSwapRequests)
  async mine(@Ctx() ctx: RequestContext<typeof meSwapRequests>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    // A viewing route (Q-51 (3)): a limited member is let through like for the schedules; only the caller's own requests are listed.
    await viewed(ctx, this.store, t);
    const { status, direction, limit, cursor } = ctx.query;
    const filter = { ...(status === undefined ? {} : { status }), ...(direction === undefined ? {} : { direction }) };
    const rows = await this.store.swapsOfPerson(t, member.userId, filter, decodeCursor(cursor), limit + 1);
    return toPage(rows, limit, (r) => ({ at: r.createdAt, id: r.id }), swapAnswer);
  }

  /**
   * pending -> declined or cancelled, once. The row is locked first, so an accept, a decline, a cancel or the expiry of the worker on the
   * same request run one after another; the conditional update is the last word (a request handled meanwhile is already_handled).
   */
  async #close(ctx: RequestContext, t: Tenant, member: Member, id: string, how: Close): Promise<unknown> {
    const request = await this.store.findSwap(t, id, 'no_key_update');
    refuseLimitedOutsider(member, request === null ? null : how.party(request));
    if (request === null) throw notFound('swap request');
    const result = how.decide(coreSwapOf(request), member.userId, ctx.now.getTime());
    if (!result.ok) throw swapRefusal(result.error);
    const closed = await this.store.closeSwap(t, request.id, how.status, ctx.now);
    if (closed === null) throw swapRefusal('oncall.swap.already_handled');
    for (const note of result.notify) await this.store.insertOutbox(t, swapOutboxPayload(note));
    const answer = swapAnswer(closed);
    await ctx.audit.record({ objectType: 'swap_request', objectId: request.id, before: swapAnswer(request), after: answer });
    return answer;
  }
}
