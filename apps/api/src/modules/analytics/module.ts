// Incident analytics (I2): GET /analytics?period=30d (numbers) and GET /analytics/records?from&to (raw rows for the web screen) for a
// member (session, bearer) or an API token with metrics:read. The action is `analytics.view` (core/config, reach `shown`, T-153): a
// member or token limited to some environments gets in while one of them exists, and every row, count and name of the answer comes
// only from the incidents of the environments `viewScope` / `tokenViewScope` give.
import { Controller, Inject, Module } from '@nestjs/common';
import { analyticsGet, analyticsRecords, MAX_RECORDS } from '@dozor/contracts/analytics';
import { ApiError, Ctx, type RequestContext, Route, tokenViewScope, viewScope } from '../../app/index.ts';
import { analyticsOf, mentioned, periodDays, periodOf, recordsOf } from './compute.ts';
import { type AnalyticsStore, type PeriodQuery, sqlAnalyticsStore, type Tenant } from './store.ts';

/** `AnalyticsStore`: the SQL one, a stand-in in tests. */
export const ANALYTICS_STORE = Symbol('dozor.analytics.store');
/** Rows of one kind read for one answer of GET /analytics; more is refused rather than counted wrongly. */
export const MAX_ROWS = 100_000;

const tooMany = (field: string): ApiError => new ApiError('limit_reached', 'the period has too many incidents, choose a shorter one', { field });

@Controller()
export class AnalyticsController {
  constructor(@Inject(ANALYTICS_STORE) private readonly store: AnalyticsStore) {}

  @Route(analyticsGet)
  async get(@Ctx() ctx: RequestContext<typeof analyticsGet>): Promise<unknown> {
    const t = tenantOf(ctx);
    const days = periodDays(ctx.query.period);
    const now = ctx.now.getTime();
    const query = { ...periodOf(now, days), envIds: await this.#envScope(ctx, t), limit: MAX_ROWS + 1 };
    const { incidents, alerts, pages } = await this.#rows(t, query, 'query.period');
    return analyticsOf(now, days, incidents, alerts, pages);
  }

  @Route(analyticsRecords)
  async records(@Ctx() ctx: RequestContext<typeof analyticsRecords>): Promise<unknown> {
    const t = tenantOf(ctx);
    const fromMs = Date.parse(ctx.query.from);
    const toMs = Date.parse(ctx.query.to);
    const query = { fromMs, toMs, envIds: await this.#envScope(ctx, t), limit: MAX_RECORDS + 1 };
    const { incidents, alerts, pages } = await this.#rows(t, query, 'query.from');
    const { checkIds, userIds } = mentioned(incidents, alerts, pages);
    const checkNames = await this.store.checkNames(t, checkIds);
    const userNames = await this.store.userNames(t, userIds);
    return recordsOf(ctx.now.getTime(), fromMs, incidents, alerts, pages, checkNames, userNames);
  }

  async #rows(t: Tenant, query: PeriodQuery, field: string) {
    const incidents = await this.store.incidents(t, query);
    const alerts = await this.store.alerts(t, query);
    const pages = await this.store.pages(t, query);
    if (incidents.length >= query.limit || alerts.length >= query.limit || pages.length >= query.limit) throw tooMany(field);
    return { incidents, alerts, pages };
  }

  /**
   * The environments whose incidents the caller may count; null: every one. The foundation's `viewScope` / `tokenViewScope` for the
   * caller itself (the pipeline checks that it was asked for a limited one); anything but a member or a token is refused.
   */
  async #envScope(ctx: RequestContext, t: Tenant): Promise<readonly string[] | null> {
    if (ctx.action === null) throw new ApiError('forbidden', 'not allowed');
    if (ctx.member !== null) {
      // An unlimited caller needs no environments: both answer null for them without reading the list.
      return viewScope(ctx.member, ctx.action, ctx.member.envScope === null ? [] : await this.store.companyEnvIds(t));
    }
    if (ctx.principal.kind === 'token') {
      return tokenViewScope(ctx.principal, ctx.action, ctx.principal.envScope === null ? [] : await this.store.companyEnvIds(t));
    }
    throw new ApiError('forbidden', 'not allowed');
  }
}

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.tenant;
}

@Module({ controllers: [AnalyticsController], providers: [{ provide: ANALYTICS_STORE, useValue: sqlAnalyticsStore }] })
class AnalyticsModule {}

export const apiModule = { name: 'analytics', module: AnalyticsModule };
