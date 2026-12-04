// Deploy marks (BUSINESS_LOGIC 10, API.md `POST /deploys`): CI with an API token `deploys:write`, or a person from the service page (K5).
import { Controller, Inject, Module } from '@nestjs/common';
import { type Deploy, type ServiceDeploy, type ServiceMetrics, deploysCreate, deploysList, servicesMetrics } from '@dozor/contracts/deploys';
import { isUuid } from '@dozor/database/client';
import { objectView } from '@dozor/core/config';
import { loadServiceEnvIds } from '@dozor/database/models/core';
import type { z } from 'zod';
import { ApiError, Ctx, decodeCursor, FoundationError, keysetQuery, type Page, Route, toPage, type RequestContext, viewScope } from '../../app/index.ts';
import { decideDeploy, deployCaller, refusal, seesService, stampedBy } from './access.ts';
import { REALTIME, type Realtime } from '../ws/publisher.ts';
import { loadTokenAccess } from '../tokens/access.ts';
import { firstIncidents, FIRST_INCIDENT_WINDOW_MS, MAX_INCIDENTS_PER_PAGE } from './list.ts';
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

/** An environment by id or key; null when the company has none such. */
async function findEnv(tenant: Tenant, ref: string): Promise<string | null> {
  const where = isUuid(ref) ? { id: ref.toLowerCase() } : { key: ref };
  const row = await tenant.models.Environment.findOne({ where, attributes: ['id'], transaction: tenant.transaction });
  return row?.id ?? null;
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
 * `envIds` is null for a caller of every environment.
 */
async function readableService(ctx: RequestContext<typeof deploysList> | RequestContext<typeof servicesMetrics>, tenant: Tenant, serviceId: string): Promise<{ serviceEnvIds: readonly string[]; envIds: readonly string[] | null }> {
  const member = ctx.member;
  if (member === null) throw new ApiError('forbidden', 'not allowed');
  const companyEnvIds = (await tenant.models.Environment.findAll({ attributes: ['id'], transaction: tenant.transaction })).map((row) => row.id);
  const envIds = viewScope(member, 'services.view', companyEnvIds);
  const service = await tenant.models.Service.findOne({ where: { id: serviceId }, attributes: ['id'], transaction: tenant.transaction });
  const serviceEnvIds = service === null ? [] : await loadServiceEnvIds(tenant, serviceId, 'none');
  const view = objectView({ role: member.role, envScope: member.envScope }, { kind: 'service', envIds: serviceEnvIds }, companyEnvIds);
  if (service === null || !view.visible) throw new ApiError('not_found', 'no such service');
  return { serviceEnvIds, envIds };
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
    const { envIds } = await readableService(ctx, tenant, serviceId);
    const asked = ctx.query.env?.toLowerCase();
    // An environment outside the scope of a limited member does not exist for them.
    if (asked !== undefined && envIds !== null && !envIds.includes(asked)) throw new ApiError('not_found', 'no such environment', { field: 'query.env' });
    const scope = asked !== undefined ? [asked] : envIds;
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit);
    const rows = await models.Deploy.findAll({
      where: page.where({ serviceId, ...(scope === null ? {} : { envId: [...scope] }) }),
      order: page.order,
      limit: page.limit,
      attributes: ['id', 'envId', 'serviceId', 'version', 'deployedBy', 'source', 'at'],
      transaction: tenant.transaction,
    });
    const shown = rows.slice(0, ctx.query.limit);
    // One query for the incidents of the whole page, matched to the deploys here.
    let incidents: Awaited<ReturnType<typeof models.Incident.findAll>> = [];
    if (shown.length > 0) {
      const times = shown.map((row) => row.at.getTime());
      incidents = await models.Incident.findAll({
        where: {
          rootServiceId: serviceId,
          envId: [...new Set(shown.map((row) => row.envId))],
          startedAt: { [Symbol.for('gte')]: new Date(Math.min(...times)), [Symbol.for('lte')]: new Date(Math.max(...times) + FIRST_INCIDENT_WINDOW_MS) },
        },
        attributes: ['id', 'envId', 'rootServiceId', 'startedAt', 'number', 'title'],
        order: [['startedAt', 'ASC'], ['id', 'ASC']],
        limit: MAX_INCIDENTS_PER_PAGE,
        transaction: tenant.transaction,
      });
    }
    const first = firstIncidents(shown, incidents);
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
    // Read with a share lock: the environments of the service cannot change before this deploy is stored (core canChange).
    const serviceEnvIds = await loadServiceEnvIds(tenant, serviceId, 'share');
    const companyEnvIds = (await tenant.models.Environment.findAll({ attributes: ['id'], transaction })).map((row) => row.id);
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
