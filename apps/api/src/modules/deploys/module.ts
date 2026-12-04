// Deploy marks (BUSINESS_LOGIC 10, API.md `POST /deploys`): CI with an API token `deploys:write`, or a person from the service page (K5).
import { Controller, Module } from '@nestjs/common';
import { type Deploy, deploysCreate } from '@dozor/contracts/deploys';
import { isUuid } from '@dozor/database/client';
import { loadServiceEnvIds } from '@dozor/database/models/core';
import type { z } from 'zod';
import { ApiError, Ctx, FoundationError, Route, type RequestContext } from '../../app/index.ts';
import { decideDeploy, deployCaller, refusal, seesService, stampedBy } from './access.ts';
import { linkIncidentsTo } from './link.ts';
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

@Controller()
class DeploysController {
  @Route(deploysCreate, { action: 'deploys.mark' })
  async create(@Ctx() ctx: RequestContext<typeof deploysCreate>): Promise<z.input<typeof Deploy>> {
    const tenant = ctx.tenant;
    if (tenant === null) throw new FoundationError('deploys.create runs in a company');
    const models = deployModels(tenant);
    const { transaction } = tenant;
    const caller = deployCaller(ctx.principal, ctx.member);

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
    const decision = decideDeploy(caller.subject, { envId, serviceEnvIds, companyEnvIds });
    if (decision !== 'allowed') throw refusal(decision);

    let deployedBy = ctx.body.deployed_by;
    if (caller.kind === 'member') {
      const user = await tenant.models.User.findOne({ where: { id: caller.userId }, attributes: ['name', 'email'], transaction });
      if (user === null) throw new FoundationError('the member has no visible account');
      deployedBy = stampedBy({ name: user.name ?? null, email: user.email });
    }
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
        linked_incidents: linked,
      },
    });
    return deployAnswer(row);
  }
}

@Module({ controllers: [DeploysController] })
class DeploysModule {}

export const apiModule = { name: 'deploys', module: DeploysModule };
