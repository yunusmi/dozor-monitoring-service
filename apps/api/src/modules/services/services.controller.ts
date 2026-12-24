// Services of a company with their addresses per environment and their dependencies. Reading (`services.view`, reach `objects`): a
// list is filtered by the environments in scope, one service goes through objectView and is a 404 when not visible, and only the
// addresses of the environments in view are shown (Q-51). Changing (`services.manage`): canChange / tokenCanChange with the stored
// service read and locked in the transaction of the change.
import { Controller, Inject } from '@nestjs/common';
import { findCycle, wouldCreateCycle, type DepEdge } from '@dozor/core/config';
import {
  servicesCreate,
  servicesDelete,
  servicesGet,
  servicesList,
  servicesSetDeps,
  servicesSetEnv,
  servicesUpdate,
} from '@dozor/contracts/services';
import { ApiError, Ctx, decodeCursor, FoundationError, keysetQuery, type RequestContext, Route, toPage } from '../../app/index.ts';
import { assertMayChange, assertSees, changedService, envIdsOf, listScope, seeService, tenantOf } from './access.ts';
import { servicesUpdateDep } from './descriptors.ts';
import { checkAddress } from './addresses.ts';
import { COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { loadChecksOf } from '../checks/store.ts';
import { enforceReach, hostsByCheck } from './reach.ts';
import { addSslChecksFor } from './ssl-auto.ts';
import {
  checkEnvIdsOf,
  companyEnvIds,
  loadEdges,
  loadService,
  serialiseCompany,
  serviceIdsIn,
  shareCompany,
  type StoredService,
  type Tenant,
  withChildren,
} from './store.ts';
import { type ServiceSummary, serviceSummaries, subjectOf } from './summary.ts';
import { depView, serviceAudit, serviceEnvView, serviceView } from './view.ts';

async function reload(tenant: Tenant, id: string): Promise<StoredService> {
  const service = await loadService(tenant, id);
  if (service === null) throw new FoundationError('a service written in this transaction is missing');
  return service;
}

const cycleError = (field: string): ApiError => new ApiError('dependency_cycle', 'the dependency would close a cycle', { field });

/** A row of a read with its summary (T-413); a service the summary did not cover has none, never a made-up one. */
const withSummary = <T extends object>(view: T, summary: ServiceSummary | undefined): T | (T & { summary: ServiceSummary }) =>
  summary === undefined ? view : { ...view, summary };

@Controller()
export class ServicesController {
  constructor(@Inject(COUNT_SCAN_LIMIT) private readonly scanLimit: number) {}

  @Route(servicesList)
  async list(@Ctx() ctx: RequestContext<typeof servicesList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    // The environments a row may be found by: those in scope, narrowed to the one asked for.
    const env = ctx.query.env?.toLowerCase();
    let filterIds: string[] | null = null;
    if (scope !== null || env !== undefined) {
      const within = (scope ?? envIds).filter((id) => env === undefined || id === env);
      filterIds = await serviceIdsIn(tenant, within);
    }
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit, 'createdAt', 'id');
    const filters: Record<string, unknown> = {};
    if (filterIds !== null) filters['id'] = filterIds;
    if (ctx.query.type !== undefined) filters['type'] = ctx.query.type;
    const rows = await models.Service.findAll({
      attributes: ['id', 'name', 'type', 'ownerTeam', 'managedBy', 'createdAt'],
      where: page.where(filters),
      order: page.order,
      limit: page.limit,
      transaction,
    });
    const services = await withChildren(tenant, rows);
    // Every row is seen through the same scope: only the addresses of the environments in it, never of an archived one.
    const visible = scope ?? envIds;
    // T-413: the summary of the rows of this page (not the one read ahead for the cursor), over the environments of the list: the
    // asked one inside the scope, else every one in scope (as GET /overview). Members only: a token gets none (Q-58).
    const subject = subjectOf(ctx);
    const listed = services.slice(0, ctx.query.limit);
    const summaries = subject === null ? new Map<string, ServiceSummary>() : await serviceSummaries(tenant, subject, listed, visible.filter((id) => env === undefined || id === env), envIds, ctx.now);
    return toPage(services, ctx.query.limit, (s) => ({ at: s.createdAt, id: s.id }), (s) => withSummary(serviceView(s, s.envs.map((e) => e.envId).filter((id) => visible.includes(id))), summaries.get(s.id)));
  }

  @Route(servicesGet)
  async get(@Ctx() ctx: RequestContext<typeof servicesGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    const { service, view } = await seeService(ctx, tenant, await loadService(tenant, ctx.params.id), envIds, 'services:write');
    // T-413: the same summary as its row of the list without `env` (every environment in scope); a token gets none (Q-58).
    const subject = subjectOf(ctx);
    const summaries = subject === null ? new Map<string, ServiceSummary>() : await serviceSummaries(tenant, subject, [service], scope ?? envIds, envIds, ctx.now);
    return withSummary(serviceView(service, view.envIds), summaries.get(service.id));
  }

  @Route(servicesCreate)
  async create(@Ctx() ctx: RequestContext<typeof servicesCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const envs = ctx.body.envs ?? [];
    // Parents of the inserts: the company (services), its environments (service_envs) with KEY SHARE.
    await shareCompany(tenant);
    const envIds = await companyEnvIds(tenant, true);
    const seen = new Set<string>();
    envs.forEach((env, index) => {
      const field = `body.envs.${String(index)}.env_id`;
      const id = env.env_id.toLowerCase();
      if (seen.has(id)) throw new ApiError('validation_failed', 'an environment is named twice', { field });
      if (!envIds.includes(id)) throw new ApiError('validation_failed', 'not an environment of this company', { field });
      seen.add(id);
      checkAddress(env.base_url, `body.envs.${String(index)}.base_url`);
    });
    await assertMayChange(ctx, tenant, { before: 'new', after: changedService([...seen], [], envIds) }, envIds);
    if ((await models.Service.count({ where: { name: ctx.body.name }, transaction })) > 0) {
      throw new ApiError('conflict', 'a service with this name exists', { field: 'body.name' });
    }
    // One transaction: the service and its environments are written together or not at all.
    const row = await models.Service.create(
      { orgId, name: ctx.body.name, type: ctx.body.type, ownerTeam: ctx.body.owner_team ?? null, managedBy: ctx.body.managed_by ?? null },
      { transaction },
    );
    for (const env of envs) {
      await models.ServiceEnv.create({ orgId, serviceId: row.id, envId: env.env_id.toLowerCase(), baseUrl: env.base_url, enabled: env.enabled }, { transaction });
    }
    const created = await reload(tenant, row.id);
    await ctx.audit.record({ objectType: 'service', objectId: created.id, after: serviceAudit(created) });
    return serviceView(created, envIds);
  }

  @Route(servicesUpdate)
  async update(@Ctx() ctx: RequestContext<typeof servicesUpdate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    const envIds = await companyEnvIds(tenant);
    const { service: stored, view } = await seeService(ctx, tenant, await loadService(tenant, ctx.params.id, 'change'), envIds, 'services:write');
    const checks = (await checkEnvIdsOf(tenant, [stored.id])).get(stored.id) ?? [];
    const side = changedService(envIdsOf(stored), checks, envIds);
    await assertMayChange(ctx, tenant, { before: side, after: side }, envIds);
    const name = ctx.body.name ?? stored.name;
    if (name !== stored.name && (await models.Service.count({ where: { name }, transaction })) > 0) {
      throw new ApiError('conflict', 'a service with this name exists', { field: 'body.name' });
    }
    const ownerTeam = ctx.body.owner_team === undefined ? stored.ownerTeam : ctx.body.owner_team;
    const managedBy = ctx.body.managed_by === undefined ? stored.managedBy : ctx.body.managed_by;
    await models.Service.update({ name, ownerTeam, managedBy: managedBy as 'terraform' | null }, { where: { id: stored.id }, transaction });
    const after = await reload(tenant, stored.id);
    await ctx.audit.record({ objectType: 'service', objectId: stored.id, before: serviceAudit(stored), after: serviceAudit(after) });
    // PATCH changes no environment of the service: what the caller saw of the stored row is what it sees of the changed one.
    return serviceView(after, view.envIds);
  }

  @Route(servicesDelete)
  async remove(@Ctx() ctx: RequestContext<typeof servicesDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    const envIds = await companyEnvIds(tenant);
    // FOR UPDATE: the row is deleted; its environments, dependencies and checks go with it (cascade).
    const stored = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id, 'delete'), envIds, 'services:write');
    const checks = (await checkEnvIdsOf(tenant, [stored.id])).get(stored.id) ?? [];
    await assertMayChange(ctx, tenant, { before: changedService(envIdsOf(stored), checks, envIds), after: 'deleted' }, envIds);
    await models.Service.destroy({ where: { id: stored.id }, transaction });
    await ctx.audit.record({ objectType: 'service', objectId: stored.id, before: serviceAudit(stored) });
    return undefined;
  }

  @Route(servicesSetEnv)
  async setEnv(@Ctx() ctx: RequestContext<typeof servicesSetEnv>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const envId = ctx.params.env.toLowerCase();
    // The limits of unconfirmed domains (Q-06) count the checks of the whole company: one change at a time per company (NO KEY UPDATE,
    // which also covers the KEY SHARE the inserts need), then the environments, then the service (the order of checks.create).
    await serialiseCompany(tenant);
    // KEY SHARE on the environments: the one named stays until the row that names it is written.
    const envIds = await companyEnvIds(tenant, true);
    const stored = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id, 'change'), envIds, 'services:write');
    if (!envIds.includes(envId)) throw new ApiError('not_found', 'no such environment');
    checkAddress(ctx.body.base_url, 'body.base_url');
    const checks = (await checkEnvIdsOf(tenant, [stored.id])).get(stored.id) ?? [];
    const before = envIdsOf(stored);
    const after = before.includes(envId) ? before : [...before, envId];
    await assertMayChange(ctx, tenant, { before: changedService(before, checks, envIds), after: changedService(after, checks, envIds) }, envIds);
    const existing = stored.envs.find((env) => env.envId === envId);
    if (existing === undefined) {
      await models.ServiceEnv.create({ orgId, serviceId: stored.id, envId, baseUrl: ctx.body.base_url, enabled: ctx.body.enabled }, { transaction });
    } else {
      await models.ServiceEnv.update({ baseUrl: ctx.body.base_url, enabled: ctx.body.enabled }, { where: { serviceId: stored.id, envId }, transaction });
    }
    const updated = await reload(tenant, stored.id);
    const row = updated.envs.find((env) => env.envId === envId);
    if (row === undefined) throw new FoundationError('a service environment written in this transaction is missing');
    // A new https address: the SSL checks it needs (ssl-auto.ts), in this transaction, each audited as checks.sslAuto.
    // The HTTP checks that now reach an unconfirmed host they did not reach before and the new SSL checks are judged by the limits of
    // unconfirmed domains (Q-06, reach.ts); a refusal fails the whole change with the error of the checks module.
    const own = await loadChecksOf(tenant, [stored.id]);
    await enforceReach(tenant, { candidates: own, hostsBefore: hostsByCheck(own, new Map([[stored.id, stored]]), envIds), companyEnvIds: envIds, scan: this.scanLimit });
    await addSslChecksFor(ctx, tenant, updated, envIds, this.scanLimit);
    await ctx.audit.record({
      action: 'services.setEnv',
      objectType: 'service',
      objectId: stored.id,
      envId,
      before: existing === undefined ? null : serviceEnvView(existing),
      after: serviceEnvView(row),
    });
    return serviceEnvView(row);
  }

  @Route(servicesSetDeps)
  async setDeps(@Ctx() ctx: RequestContext<typeof servicesSetDeps>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    // The graph of the whole company is decided here: writers of dependencies run one after the other (a cycle across two requests).
    await serialiseCompany(tenant);
    const envIds = await companyEnvIds(tenant);
    const stored = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id, 'change'), envIds, 'services:write');
    const checks = (await checkEnvIdsOf(tenant, [stored.id])).get(stored.id) ?? [];
    const side = changedService(envIdsOf(stored), checks, envIds);
    await assertMayChange(ctx, tenant, { before: side, after: side }, envIds);

    const wanted = ctx.body.map((dep) => ({ to: dep.depends_on_id.toLowerCase(), confirmed: dep.confirmed }));
    const seen = new Set<string>();
    wanted.forEach((dep, index) => {
      const field = `body.${String(index)}.depends_on_id`;
      if (seen.has(dep.to)) throw new ApiError('validation_failed', 'a dependency is named twice', { field });
      if (dep.to === stored.id) throw cycleError(field);
      seen.add(dep.to);
    });
    // KEY SHARE on the targets: they stay until the edges that name them are written.
    const targets = await models.Service.findAll({ attributes: ['id'], where: { id: [...seen] }, transaction, lock: transaction.LOCK.KEY_SHARE });
    const known = new Set(targets.map((t) => t.id));
    wanted.forEach((dep, index) => {
      if (!known.has(dep.to)) throw new ApiError('validation_failed', 'not a service of this company', { field: `body.${String(index)}.depends_on_id` });
    });

    const now = ctx.now;
    const current = new Map(stored.deps.map((dep) => [dep.dependsOnId, dep]));
    const next = wanted.map((dep) => {
      const old = current.get(dep.to);
      // A traffic edge stays one; `confirmed` changes it only when sent. A new edge is a manual one, confirmed when it is made.
      if (old?.source === 'traffic') {
        const confirmedAt = dep.confirmed === undefined ? old.confirmedAt : dep.confirmed ? (old.confirmedAt ?? now) : null;
        return { to: dep.to, source: 'traffic' as const, confirmedAt };
      }
      return { to: dep.to, source: 'manual' as const, confirmedAt: old?.confirmedAt ?? now };
    });
    const others = (await loadEdges(tenant)).filter((edge) => edge.from !== stored.id);
    const edges: DepEdge[] = [...others, ...next.map((d) => ({ from: stored.id, to: d.to, source: d.source, confirmed: d.confirmedAt !== null }))];
    if (findCycle(edges) !== null) throw cycleError('body');

    const keep = new Set(next.map((d) => d.to));
    const dropped = stored.deps.filter((dep) => !keep.has(dep.dependsOnId)).map((dep) => dep.dependsOnId);
    if (dropped.length > 0) await models.ServiceDep.destroy({ where: { serviceId: stored.id, dependsOnId: dropped }, transaction });
    for (const dep of next) {
      const old = current.get(dep.to);
      if (old === undefined) {
        await models.ServiceDep.create({ orgId, serviceId: stored.id, dependsOnId: dep.to, source: dep.source, confirmedAt: dep.confirmedAt }, { transaction });
      } else if (old.source !== dep.source || old.confirmedAt?.getTime() !== dep.confirmedAt?.getTime()) {
        await models.ServiceDep.update({ source: dep.source, confirmedAt: dep.confirmedAt }, { where: { serviceId: stored.id, dependsOnId: dep.to }, transaction });
      }
    }
    const after = await reload(tenant, stored.id);
    await ctx.audit.record({ action: 'services.setDeps', objectType: 'service', objectId: stored.id, before: { deps: stored.deps.map(depView) }, after: { deps: after.deps.map(depView) } });
    return after.deps.map(depView);
  }

  @Route(servicesUpdateDep)
  async updateDep(@Ctx() ctx: RequestContext<typeof servicesUpdateDep>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    await serialiseCompany(tenant);
    const envIds = await companyEnvIds(tenant);
    const stored = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id, 'change'), envIds, 'services:write');
    const checks = (await checkEnvIdsOf(tenant, [stored.id])).get(stored.id) ?? [];
    const side = changedService(envIdsOf(stored), checks, envIds);
    await assertMayChange(ctx, tenant, { before: side, after: side }, envIds);
    const to = ctx.params.to.toLowerCase();
    const old = stored.deps.find((dep) => dep.dependsOnId === to);
    if (old === undefined) throw new ApiError('not_found', 'no such dependency');
    if (old.source === 'manual' && !ctx.body.confirmed) {
      throw new ApiError('validation_failed', 'a manual dependency is always confirmed; remove it instead', { field: 'body.confirmed' });
    }
    const confirmedAt = ctx.body.confirmed ? (old.confirmedAt ?? ctx.now) : null;
    if (confirmedAt !== null && old.confirmedAt === null) {
      // Confirming makes the edge count: it must not close a cycle of counting edges.
      const others = (await loadEdges(tenant)).filter((edge) => !(edge.from === stored.id && edge.to === to));
      if (wouldCreateCycle(others, { from: stored.id, to }) !== null) throw cycleError('params.to');
    }
    if (confirmedAt?.getTime() !== old.confirmedAt?.getTime()) {
      await models.ServiceDep.update({ confirmedAt }, { where: { serviceId: stored.id, dependsOnId: to }, transaction });
    }
    const after = { ...old, confirmedAt };
    await ctx.audit.record({ action: 'services.updateDep', objectType: 'service', objectId: stored.id, before: { dep: depView(old) }, after: { dep: depView(after) } });
    return depView(after);
  }
}
