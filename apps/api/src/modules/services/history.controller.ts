// GET /services/{id}/history (S3/K6, T-342). The service goes through objectView like GET /services/{id} (a 404 when not visible), and
// only the environments of it the caller sees are read: day cells, incidents and deploys of those (or of the one asked), changes of the
// checks the caller sees there, and the maintenance windows of the service (they have no environment). See history.ts.
import { Controller } from '@nestjs/common';
import { servicesHistory } from '@dozor/contracts/services';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { assertSees, listScope, serviceView, tenantOf } from './access.ts';
import { decodeHistoryCursor, encodeHistoryCursor, historyDays, historyWindow, readDayCounts, readTimeline } from './history.ts';
import { DAY_PARAMS } from './read-params.ts';
import { companyEnvIds, loadService } from './store.ts';

@Controller()
export class HistoryController {
  @Route(servicesHistory)
  async history(@Ctx() ctx: RequestContext<typeof servicesHistory>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    // A limited member none of whose environments exists: env_scope_denied, as every list of this module.
    listScope(ctx, envIds);
    const member = ctx.member;
    if (member === null) throw new ApiError('forbidden', 'not a member of the company');
    const service = assertSees(ctx, await loadService(tenant, ctx.params.id), envIds);
    const seen = serviceView(ctx, service, envIds).envIds;
    const env = ctx.query.env?.toLowerCase();
    // An environment the caller does not see of this service is answered like one that does not exist.
    if (env !== undefined && !seen.includes(env)) throw new ApiError('not_found', 'no such environment of the service', { field: 'query.env' });
    const shown = env === undefined ? [...seen] : [env];

    const cursor = ctx.query.cursor === undefined ? undefined : decodeHistoryCursor(ctx.query.cursor);
    const asked = { from: ctx.query.from === undefined ? undefined : new Date(ctx.query.from), to: ctx.query.to === undefined ? undefined : new Date(ctx.query.to), now: ctx.now };
    const { from, to } = historyWindow(asked, cursor);
    const { days, uptime } = historyDays(await readDayCounts(tenant, service.id, shown, from, to), from, to, ctx.now, DAY_PARAMS);
    const page = await readTimeline(tenant, {
      serviceId: service.id,
      envIds: shown,
      from,
      to,
      cursor,
      limit: ctx.query.limit,
      subject: { role: member.role, envScope: member.envScope },
      companyEnvIds: envIds,
      serviceEnvIds: service.envs.map((e) => e.envId),
      narrowed: env !== undefined,
    });
    return {
      service_id: service.id,
      env_ids: shown,
      from: from.toISOString(),
      to: to.toISOString(),
      uptime,
      days,
      items: page.items,
      next_cursor: page.next === null ? null : encodeHistoryCursor({ ...page.next, from, to }),
    };
  }
}
