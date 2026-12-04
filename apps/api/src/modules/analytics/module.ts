// Incident analytics (I2): GET /analytics?period=30d for a member (session, bearer) or an API token with metrics:read.
// The action is `view`: core/config has no action of its own for analytics, and `view` is company-wide, so a member or a token limited
// to some environments is refused by the pipeline (deny by default). The handler still keeps only incidents of the caller's
// environments, so the answer stays right once core gives analytics a reach that lets limited callers in (see the report of T-149).
import { Controller, Inject, Module } from '@nestjs/common';
import { analyticsGet } from '@dozor/contracts/analytics';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { analyticsOf, periodDays, periodOf } from './compute.ts';
import { type AnalyticsStore, sqlAnalyticsStore } from './store.ts';

/** `AnalyticsStore`: the SQL one, a stand-in in tests. */
export const ANALYTICS_STORE = Symbol('dozor.analytics.store');
/** Rows of one kind read for one answer; more is refused rather than counted wrongly. */
export const MAX_ROWS = 100_000;

/** The environments whose incidents the caller may count; null: every one. Anything but a member or a token is refused. */
export function envScopeOf(ctx: RequestContext): readonly string[] | null {
  if (ctx.member !== null) return ctx.member.envScope;
  if (ctx.principal.kind === 'token') return ctx.principal.envScope;
  throw new ApiError('forbidden', 'not allowed');
}

@Controller()
export class AnalyticsController {
  constructor(@Inject(ANALYTICS_STORE) private readonly store: AnalyticsStore) {}

  @Route(analyticsGet, { action: 'view' })
  async get(@Ctx() ctx: RequestContext<typeof analyticsGet>): Promise<unknown> {
    const t = ctx.tenant;
    if (t === null) throw new ApiError('forbidden', 'not allowed');
    const days = periodDays(ctx.query.period);
    const now = ctx.now.getTime();
    const query = { ...periodOf(now, days), envIds: envScopeOf(ctx), limit: MAX_ROWS + 1 };
    const incidents = await this.store.incidents(t, query);
    const alerts = await this.store.alerts(t, query);
    if (incidents.length > MAX_ROWS || alerts.length > MAX_ROWS) {
      throw new ApiError('limit_reached', 'the period has too many incidents, choose a shorter one', { field: 'query.period' });
    }
    return analyticsOf(now, days, incidents, alerts);
  }
}

@Module({ controllers: [AnalyticsController], providers: [{ provide: ANALYTICS_STORE, useValue: sqlAnalyticsStore }] })
class AnalyticsModule {}

export const apiModule = { name: 'analytics', module: AnalyticsModule };
