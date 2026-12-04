// The signals of a cron job (BUSINESS_LOGIC 3): POST /api/v1/heartbeat/{token}[/start|/finish|/fail], no login, the secret is the path.
// Q-05 (open): the path is the one of the contract (API.md); `/hb/{token}` of BUSINESS_LOGIC and screen X5 is not served.
import { Controller } from '@nestjs/common';
import { heartbeatFail, heartbeatFinish, heartbeatPing, heartbeatStart } from '@dozor/contracts/heartbeat';
import { Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import { type HeartbeatEvent, recordSignal } from './signals.ts';

const ACK = { ok: true } as const;

/** What the four endpoints share: the same params, no body. */
type SignalContext = Pick<RequestContext, 'tenant' | 'principal' | 'now'> & { readonly params: { readonly token: string } };

async function signal(ctx: SignalContext, event: HeartbeatEvent): Promise<typeof ACK> {
  const { tenant, principal } = ctx;
  if (tenant === null || principal.kind !== 'path_token') throw new FoundationError('a heartbeat signal runs in the scope of its company');
  await recordSignal(tenant, principal.objectId, ctx.params.token, event, ctx.now.getTime());
  return ACK;
}

@Controller()
export class HeartbeatController {
  @Route(heartbeatPing)
  ping(@Ctx() ctx: RequestContext<typeof heartbeatPing>): Promise<typeof ACK> {
    return signal(ctx, 'ping');
  }

  @Route(heartbeatStart)
  start(@Ctx() ctx: RequestContext<typeof heartbeatStart>): Promise<typeof ACK> {
    return signal(ctx, 'start');
  }

  @Route(heartbeatFinish)
  finish(@Ctx() ctx: RequestContext<typeof heartbeatFinish>): Promise<typeof ACK> {
    return signal(ctx, 'finish');
  }

  @Route(heartbeatFail)
  fail(@Ctx() ctx: RequestContext<typeof heartbeatFail>): Promise<typeof ACK> {
    return signal(ctx, 'fail');
  }
}
