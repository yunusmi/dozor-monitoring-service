// Deploy marks (BUSINESS_LOGIC 10, API.md `POST /deploys`): CI with an API token `deploys:write`, or a person from the service page (K5).
import { Controller, Inject, Module } from '@nestjs/common';
import { FIRST_INCIDENT_WINDOW_S, type Deploy, type ServiceDeploy, type ServiceMetrics, deploysCreate, deploysList, servicesMetrics } from '@dozor/contracts/deploys';
import { isUuid } from '@dozor/database/client';
import { objectView } from '@dozor/core/config';
import { loadServiceEnvIds } from '@dozor/database/models/core';
import type { z } from 'zod';
import { ApiError, Ctx, decodeCursor, FoundationError, keysetQuery, type Page, Route, toPage, type RequestContext, viewScope } from '../../app/index.ts';
import { decideDeploy, deployCaller, refusal, seesService, stampedBy } from './access.ts';
import { REALTIME, type Realtime } from '../ws/publisher.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import { FIRST_INCIDENTS_SQL, firstIncidentsOf } from './list.ts';
import { linkIncidentsTo } from './link.ts';
import { RANGES, readMetrics } from './metrics.ts';
import { type DeployRecord, deployModels, type Tenant } from './models.ts';

export function deployAnswer(row: DeployRecord): z.input<typeof Deploy> {
  return {
    id: row.id,
    env_id: row.envId,
    service_id: row.serviceId,
    version: row.version,
    deployed_by: row.deployedBy,
    source: row.source,
    at: row.at.toISOString(),
  };
}

/** A live environment by id or key; null when the company has none such or it is archived (Q-65: an archived one grants nothing). */
async function findEnv(tenant: Tenant, ref: string): Promise<string | null> {
  const where = isUuid(ref) ? { id: ref.toLowerCase(), archivedAt: null } : { key: ref, archivedAt: null };
  const row = await tenant.models.Environment.findOne({ where, attributes: ['id'], transaction: tenant.transaction });
  return row?.id ?? null;
}

/**
 * The environments of the company that are not archived (Q-65, T-177): an archived one grants nothing and shows nothing, to a caller of
 * every environment too, until it is restored.
 */
async function liveEnvIds(tenant: Tenant): Promise<string[]> {
  return (await tenant.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: tenant.transaction })).map((row) => row.id);
}

/** A service by id or name; null when the company has none such. */
async function findService(tenant: Tenant, ref: string): Promise<string | null> {
  const where = isUuid(ref) ? { id: ref.toLowerCase() } : { name: ref };
  const row = await tenant.models.Service.findOne({ where, attributes: ['id'], transaction: tenant.transaction });
  return row?.id ?? null;
}

/**
 * The service of a service screen and the environments of it the caller may read (Q-51): a limited member gets the service only when
 * one of its environments is in their scope (`objectView`), else it is a 404 like a missing one, and only data of those environments.
 * `envIds` is null for a caller of every environment. Only live environments count: `liveIds` are those of the company, `serviceEnvIds`
 * those of the service (an archived environment of the service is left out), `envIds` those of the scope.
 */
async function readableService(
  ctx: RequestContext<typeof deploysList> | RequestContext<typeof servicesMetrics>,
  tenant: Tenant,
  serviceId: string,
): Promise<{ liveIds: readonly string[]; serviceEnvIds: readonly string[]; envIds: readonly string[] | null }> {
  const member = ctx.member;
  if (member === null) throw new ApiError('forbidden', 'not allowed');
  const liveIds = await liveEnvIds(tenant);
  const envIds = viewScope(member, 'services.view', liveIds);
  const service = await tenant.models.Service.findOne({ where: { id: serviceId }, attributes: ['id'], transaction: tenant.transaction });
  const live = new Set(liveIds);
  const serviceEnvIds = service === null ? [] : (await loadServiceEnvIds(tenant, serviceId, 'none')).filter((id) => live.has(id));
  const view = objectView({ role: member.role, envScope: member.envScope }, { kind: 'service', envIds: serviceEnvIds }, liveIds);
  if (service === null || !view.visible) throw new ApiError('not_found', 'no such service');
  return { liveIds, serviceEnvIds, envIds };
}

@Controller()
class DeploysController {
  constructor(@Inject(REALTIME) private readonly realtime: Realtime) {}

  @Route(deploysList)
  async list(@Ctx() ctx: RequestContext<typeof deploysList>): Promise<Page<z.input<typeof ServiceDeploy>>> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new FoundationError('deploys.list runs in a company');
    const models = deployModels(tenant);
    const serviceId = ctx.params.id.toLowerCase();
    const { liveIds, envIds } = await readableService(ctx, tenant, serviceId);
    const asked = ctx.query.env?.toLowerCase();
    // An environment outside the scope of a limited member does not exist for them.
    if (asked !== undefined && envIds !== null && !envIds.includes(asked)) throw new ApiError('not_found', 'no such environment', { field: 'query.env' });
    // Deploys of an archived environment are shown to nobody (an unknown or archived `env` of an unlimited caller: an empty list).
    const readable = envIds ?? liveIds;
    const scope = asked === undefined ? readable : readable.filter((id) => id === asked);
    if (scope.length === 0) return { items: [], next_cursor: null };
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit);
    const rows = await models.Deploy.findAll({
      where: page.where({ serviceId, envId: [...scope] }),
      order: page.order,
      limit: page.limit,
      attributes: ['id', 'envId', 'serviceId', 'version', 'deployedBy', 'source', 'at'],
      transaction: tenant.transaction,
    });
    const shown = rows.slice(0, ctx.query.limit);
    // One statement for the first incident of every deploy of the page.
    const first: ReadonlyMap<string, { title: string; after_s: number }> = shown.length === 0 ? new Map() : firstIncidentsOf(await tenant.query(FIRST_INCIDENTS_SQL, [tenant.orgId, shown.map((row) => row.id), FIRST_INCIDENT_WINDOW_S]));
    return toPage(rows, ctx.query.limit, (row) => ({ at: row.at, id: row.id }), (row) => ({ ...deployAnswer(row), message: null, first_incident: first.get(row.id) ?? null }));
  }

  @Route(servicesMetrics)
  async metrics(@Ctx() ctx: RequestContext<typeof servicesMetrics>): Promise<z.input<typeof ServiceMetrics>> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new FoundationError('services.metrics runs in a company');
    const models = deployModels(tenant);
    const serviceId = ctx.params.id.toLowerCase();
    const { serviceEnvIds, envIds } = await readableService(ctx, tenant, serviceId);
    const readable = envIds === null ? serviceEnvIds : serviceEnvIds.filter((id) => envIds.includes(id));
    const asked = ctx.query.env?.toLowerCase();
    if (asked !== undefined && !readable.includes(asked)) throw new ApiError('not_found', 'no such environment', { field: 'query.env' });
    const read = asked === undefined ? readable : [asked];
    const empty = { source: null, points: [], summary: { rps: null, rps_prev: null, p95_ms: null, err_pct: null, err_pct_after_deploy: null, sql_p95_ms: null }, routes: [] };
    if (read.length === 0) return empty;
    const since = new Date(ctx.now.getTime() - RANGES[ctx.query.range].windowMs);
    const latest = await models.Deploy.findOne({
      where: { serviceId, envId: [...read], at: { [Symbol.for('gte')]: since } },
      attributes: ['id', 'envId', 'serviceId', 'version', 'deployedBy', 'source', 'at'],
      order: [['at', 'DESC'], ['id', 'DESC']],
      transaction: tenant.transaction,
    });
    return readMetrics(tenant, { serviceId, envIds: read, range: ctx.query.range, now: ctx.now, lastDeployAt: latest?.at ?? null });
  }

  @Route(deploysCreate)
  async create(@Ctx() ctx: RequestContext<typeof deploysCreate>): Promise<z.input<typeof Deploy>> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new FoundationError('deploys.create runs in a company');
    const models = deployModels(tenant);
    const { transaction } = tenant;
    // A token is read again with its creator in this transaction (share lock): a right lost since the authentication is seen.
    const access = ctx.principal.kind === 'token' ? await loadTokenAccess(tenant, ctx.principal, 'share') : null;
    const caller = deployCaller(ctx.principal, ctx.member, access);

    // One statement at a time: the queries share the transaction of the request.
    const serviceId = await findService(tenant, ctx.body.service);
    if (serviceId === null) throw refusal('service_not_visible');
    // An archived environment is no environment of the company or of the service here (Q-65): nothing is granted through it.
    const companyEnvIds = await liveEnvIds(tenant);
    const live = new Set(companyEnvIds);
    // Read with a share lock: the environments of the service cannot change before this deploy is stored (core canChange).
    const serviceEnvIds = (await loadServiceEnvIds(tenant, serviceId, 'share')).filter((id) => live.has(id));
    // A service the caller cannot see is answered like a missing one before anything else is said (also about the environment).
    if (!seesService(caller.subject, serviceEnvIds, companyEnvIds)) throw refusal('service_not_visible');
    const envId = await findEnv(tenant, ctx.body.env);
    if (envId === null) {
      // A limited caller learns nothing about environments outside their scope, not even whether one exists.
      if (caller.subject.envScope !== null) throw refusal('env_out_of_scope');
      throw new ApiError('not_found', 'no such environment', { field: 'body.env' });
    }
    const decision = decideDeploy(caller, { envId, serviceEnvIds, companyEnvIds }, ctx.now.getTime());
    if (decision !== 'allowed') throw refusal(decision);

    let deployedBy = ctx.body.deployed_by;
    if (caller.kind === 'token' && deployedBy === undefined) throw new ApiError('validation_failed', 'a CI job says who deployed', { field: 'body.deployed_by' });
    if (caller.kind === 'member') {
      const user = await tenant.models.User.findOne({ where: { id: caller.userId }, attributes: ['name', 'email'], transaction });
      if (user === null) throw new FoundationError('the member has no visible account');
      deployedBy = stampedBy({ name: user.name ?? null, email: user.email });
    }
    if (deployedBy === undefined) throw new FoundationError('no one to stamp as the deployer');
    const source = caller.kind === 'member' ? 'manual' : 'ci';
    const created = await models.Deploy.create({ orgId: tenant.orgId, envId, serviceId, version: ctx.body.version, deployedBy, source }, { transaction });
    // `at` is the time of the database; read the row back rather than trusting what the insert returned.
    const row = await models.Deploy.findOne({
      where: { id: created.id },
      attributes: ['id', 'envId', 'serviceId', 'version', 'deployedBy', 'source', 'at'],
      transaction,
    });
    if (row === null) throw new FoundationError('the deploy just stored is not visible');
    const linked = await linkIncidentsTo(tenant, models, row);
    await ctx.audit.record({
      objectType: 'deploy',
      objectId: row.id,
      envId: row.envId,
      before: null,
      // The name of a person is not copied into the audit log: the actor of the entry says who it was.
      after: {
        service_id: row.serviceId,
        env_id: row.envId,
        version: row.version,
        source: row.source,
        ...(caller.kind === 'token' ? { deployed_by: row.deployedBy } : {}),
        linked_incidents: linked.map((link) => link.incidentId),
      },
    });
    // Invalidation hints for the open incident pages, sent after the COMMIT of the request (a rollback drops them).
    for (const link of linked) {
      this.realtime.publish(ctx, tenant, {
        type: 'incident.event',
        org_id: tenant.orgId,
        env_id: row.envId,
        at: row.at.toISOString(),
        data: { incident_id: link.incidentId, event_id: link.eventId, event_type: 'note' },
      });
    }
    return deployAnswer(row);
  }
}

@Module({ controllers: [DeploysController] })
class DeploysModule {}

export const apiModule = { name: 'deploys', module: DeploysModule };
