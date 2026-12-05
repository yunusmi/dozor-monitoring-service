import { ApiError, type Member, type RequestContext } from '../../app/index.ts';
import type { Tenant } from './store.ts';

export function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.tenant;
}

export function memberOf(ctx: RequestContext): Member {
  // Anything but a member is refused, never treated as unlimited.
  if (ctx.member === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.member;
}
