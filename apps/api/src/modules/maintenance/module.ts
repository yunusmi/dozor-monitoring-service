// Maintenance windows (API.md `GET/POST /maintenance`, X4). A window belongs to services and has no environment of its own, so planning
// one is company-wide (core: `maintenance.manage`, engineer, never for a member limited to some environments); seeing them is
// `maintenance.view`, where a limited member gets only the windows of services they see, with only those services (Q-51).
import { Controller, Module } from '@nestjs/common';
import { type MaintenanceWindow, maintenanceCreate, maintenanceList } from '@dozor/contracts/maintenance';
import type { z } from 'zod';
import { ApiError, Ctx, decodeCursor, FoundationError, keysetQuery, type Page, Route, toPage, type RequestContext, viewScope } from '../../app/index.ts';
import { maintenanceModels, type Tenant } from './models.ts';
import { listWhere, serviceIdsOf, visibleServices, windowAnswer } from './rules.ts';

type WindowAnswer = z.input<typeof MaintenanceWindow>;

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError(`${ctx.endpoint.id} runs in a company`);
  return ctx.tenant;
}

@Controller()
class MaintenanceController {
  @Route(maintenanceList)
  async list(@Ctx() ctx: RequestContext<typeof maintenanceList>): Promise<Page<WindowAnswer>> {
    const tenant = tenantOf(ctx);
    const member = ctx.member;
    if (member === null) throw new ApiError('forbidden', 'not allowed');
    const { MaintenanceWindow: Windows } = maintenanceModels(tenant);
    const { transaction } = tenant;
    // `maintenance.view` is a `shown` action: the foundation requires `viewScope` for a limited member (null: every environment).
    // An archived environment grants nothing (Q-65, T-177): it is not an environment of the company here, so a scope that names it
    // shows nothing through it, and a scope that names only archived ones is refused like one whose environments are gone.
    const companyEnvIds = (await tenant.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction })).map((row) => row.id);
    const envIds = viewScope(member, 'maintenance.view', companyEnvIds);
    let visible: ReadonlySet<string> | null = null;
    if (envIds !== null) {
      const rows = await tenant.models.ServiceEnv.findAll({ where: { envId: [...envIds] }, attributes: ['serviceId', 'envId'], transaction });
      visible = visibleServices({ role: member.role, envScope: envIds }, rows, companyEnvIds);
      if (visible?.size === 0) return { items: [], next_cursor: null };
    }
    const where = listWhere({ from: ctx.query.from, to: ctx.query.to }, visible);
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit, 'startsAt', 'id');
    const rows = await Windows.findAll({
      where: page.where(where),
      order: page.order,
      limit: page.limit,
      attributes: ['id', 'title', 'startsAt', 'endsAt', 'serviceIds', 'message', 'suppressAlerts', 'repeat'],
      transaction,
    });
    return toPage(rows, ctx.query.limit, (row) => ({ at: row.startsAt, id: row.id }), (row) => windowAnswer(row, visible));
  }

  @Route(maintenanceCreate)
  async create(@Ctx() ctx: RequestContext<typeof maintenanceCreate>): Promise<WindowAnswer> {
    const tenant = tenantOf(ctx);
    // The central check refuses a company-wide action to a limited member; asked again here, deny by default.
    if (ctx.member === null || ctx.member.envScope !== null) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
    const { MaintenanceWindow: Windows } = maintenanceModels(tenant);
    const { transaction } = tenant;
    const body = ctx.body;
    const serviceIds = serviceIdsOf(body.service_ids);
    const found = await tenant.models.Service.findAll({ where: { id: serviceIds }, attributes: ['id'], transaction });
    if (found.length !== serviceIds.length) throw new ApiError('validation_failed', 'no such service', { field: 'body.service_ids' });
    const row = await Windows.create(
      {
        orgId: tenant.orgId,
        title: body.title,
        startsAt: new Date(body.starts_at),
        endsAt: new Date(body.ends_at),
        serviceIds,
        message: body.message,
        suppressAlerts: body.suppress_alerts,
        repeat: body.repeat ?? null,
      },
      { transaction },
    );
    const answer = windowAnswer(row, null);
    await ctx.audit.record({ objectType: 'maintenance_window', objectId: row.id, before: null, after: { ...answer } });
    return answer;
  }
}

@Module({ controllers: [MaintenanceController] })
class MaintenanceModule {}

export const apiModule = { name: 'maintenance', module: MaintenanceModule };
