// GET /me/shift (T-311, web T-066 and the desktop alerts of the shell): whether the person of the request is on call now in this company,
// and until when. Only the caller's own state is answered. Schedules are read as the timeline reads them (rules.ts coreScheduleOf: the
// newest MAX_OVERRIDES overrides of each schedule touching the horizon, a member who left is on vacation).
import { Controller, Inject } from '@nestjs/common';
import { MAX_INSTANT, MAX_OVERRIDES } from '@dozor/core/oncall';
import { meShift } from '@dozor/contracts/oncall';
import { Ctx, LOGGER, type Logger, type RequestContext, Route } from '../../app/index.ts';
import { memberOf, tenantOf, viewed } from './access.ts';
import { capped, coreScheduleOf, departedOf } from './rules.ts';
import { MAX_SCHEDULES } from './schedules.controller.ts';
import { SHIFT_HORIZON_MS, shiftOf } from './shift.ts';
import type { OnCallStore } from './store.ts';
import { ONCALL_STORE } from './tokens.ts';

@Controller()
export class ShiftController {
  constructor(
    @Inject(ONCALL_STORE) private readonly store: OnCallStore,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Route(meShift)
  async shift(@Ctx() ctx: RequestContext<typeof meShift>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    // A limited member may look at schedules (Q-51 (3)); one none of whose environments exists is refused like on the schedules list.
    await viewed(ctx, this.store, t);
    const now = ctx.now.getTime();
    const horizon = Math.min(SHIFT_HORIZON_MS, MAX_INSTANT - now);
    if (horizon <= 0) return { on_shift: false, until: null };
    const recs = await this.store.listSchedules(t, MAX_SCHEDULES);
    if (recs.length === 0) return { on_shift: false, until: null };
    const window = { from: now, to: now + horizon };
    const calendar = await this.store.vacationsIn(t, window.from, window.to);
    const read = await this.store.overridesOfSchedules(t, recs.map((r) => r.id), new Date(window.from), new Date(window.to), MAX_OVERRIDES + 1);
    const members = await this.store.membersAmong(t, recs.flatMap((r) => r.layers.flatMap((l) => l.members)));
    const schedules = recs.map((rec) => {
      const own = capped(read.filter((o) => o.scheduleId === rec.id), MAX_OVERRIDES);
      if (own.truncated) this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: rec.id, limit: MAX_OVERRIDES });
      return coreScheduleOf(rec, own.rows, departedOf(rec, members), window, calendar).schedule;
    });
    return shiftOf(schedules, member.userId, now, horizon);
  }
}
