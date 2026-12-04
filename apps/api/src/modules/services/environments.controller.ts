// Environments of a company: list, create, change, copy with a dry run. Company-level actions of core (environments.*, view): a
// member limited to some environments is refused by the central check before a handler runs (Q-51 (2)).
import { Controller, Inject } from '@nestjs/common';
import { canChange, isProductionEnvironment } from '@dozor/core/config';
import { LIMITS } from '@dozor/contracts/common';
import { environmentsCopy, environmentsCreate, environmentsList } from '@dozor/contracts/environments';
import type { Keyring } from '@dozor/crypto/keyring';
import { ApiError, Ctx, KEYRING, LOGGER, type Logger, Reply, type RequestContext, Route } from '../../app/index.ts';
import { changedService, tenantOf } from './access.ts';
import { copyChecks, copySecretValues, copySources, planCopy, planError, plannedRows, previewOf } from './copy.ts';
import { environmentsUpdate } from './descriptors.ts';
import { checkNewEnvironment, checkRename } from './environment-rules.ts';
import { checkEnvIdsOf, loadEnvironment, loadEnvironments, serialiseCompany, type StoredEnvironment, type Tenant } from './store.ts';
import { environmentAudit, environmentView } from './view.ts';

const envNotFound = (): ApiError => new ApiError('not_found', 'no such environment');
const tooMany = (): ApiError => new ApiError('limit_reached', `a company has at most ${String(LIMITS.environments)} environments`);

async function reloadEnvironment(tenant: Tenant, id: string): Promise<StoredEnvironment> {
  const env = await loadEnvironment(tenant, id);
  if (env === null) throw new Error('an environment written in this transaction is missing');
  return env;
}

@Controller()
export class EnvironmentsController {
  constructor(
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Route(environmentsList)
  async list(@Ctx() ctx: RequestContext<typeof environmentsList>): Promise<unknown> {
    return (await loadEnvironments(tenantOf(ctx))).map(environmentView);
  }

  @Route(environmentsCreate)
  async create(@Ctx() ctx: RequestContext<typeof environmentsCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const { name, key } = ctx.body;
    // Creations of one company one after the other: the name, key and count checks cannot both pass for two requests.
    await serialiseCompany(tenant);
    const existing = await loadEnvironments(tenant);
    if (existing.length >= LIMITS.environments) throw tooMany();
    checkNewEnvironment(name, key, existing);
    const oncallEnabled = ctx.body.oncall_enabled ?? isProductionEnvironment({ name, key });
    const row = await models.Environment.create({ orgId, name, key, oncallEnabled }, { transaction });
    const created = await reloadEnvironment(tenant, row.id);
    await ctx.audit.record({ objectType: 'environment', objectId: created.id, envId: created.id, after: environmentAudit(created) });
    return environmentView(created);
  }

  @Route(environmentsUpdate)
  async update(@Ctx() ctx: RequestContext<typeof environmentsUpdate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    // The company first (names are unique in it), then the row itself: the same order as a creation.
    await serialiseCompany(tenant);
    const stored = await loadEnvironment(tenant, ctx.params.id, 'change');
    if (stored === null) throw envNotFound();
    const name = ctx.body.name ?? stored.name;
    const oncallEnabled = ctx.body.oncall_enabled ?? stored.oncallEnabled;
    if (name !== stored.name) checkRename(name, (await loadEnvironments(tenant)).filter((env) => env.id !== stored.id));
    if (name !== stored.name || oncallEnabled !== stored.oncallEnabled) {
      await models.Environment.update({ name, oncallEnabled }, { where: { id: stored.id }, transaction });
    }
    const after = await reloadEnvironment(tenant, stored.id);
    await ctx.audit.record({ objectType: 'environment', objectId: stored.id, envId: stored.id, before: environmentAudit(stored), after: environmentAudit(after) });
    return environmentView(after);
  }

  @Route(environmentsCopy)
  async copy(@Ctx() ctx: RequestContext<typeof environmentsCopy>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const dryRun = ctx.query.dry_run === 'true';
    if (!dryRun) await serialiseCompany(tenant);
    // KEY SHARE: the source stays while its addresses are copied, and the new row names it (copied_from).
    const source = await loadEnvironment(tenant, ctx.params.id, 'share');
    if (source === null) throw envNotFound();
    const existing = await loadEnvironments(tenant, !dryRun);
    if (!dryRun && existing.length >= LIMITS.environments) throw tooMany();
    const sources = await copySources(tenant, source.id, !dryRun);
    const plan = planCopy(ctx.body, existing, sources);
    const [first] = plan.errors;
    if (first !== undefined) throw planError(first);

    if (dryRun) {
      // Nothing is written; the preview is still an action of the company that the audit log shows.
      await ctx.audit.record({ action: 'environments.copy_preview', objectType: 'environment', objectId: source.id, envId: source.id, after: { dry_run: true, services: plan.summary.total, matched: plan.summary.matched } });
      return new Reply(200, previewOf(plan));
    }

    const oncallEnabled = ctx.body.copy.oncall ? source.oncallEnabled : false;
    const row = await models.Environment.create({ orgId, name: ctx.body.name, key: ctx.body.key, oncallEnabled, copiedFrom: source.id }, { transaction });
    const companyEnvIds = [...existing.map((env) => env.id), row.id];
    const checkEnvIds = await checkEnvIdsOf(tenant, sources.map((s) => s.service.id));
    const rows = plannedRows(plan, sources);
    for (const [index, planned] of rows.entries()) {
      const service = sources[index]?.service;
      if (service === undefined) continue;
      const envIds = service.envs.map((env) => env.envId);
      const before = changedService(envIds, checkEnvIds.get(service.id) ?? [], companyEnvIds);
      const after = changedService([...envIds, row.id], checkEnvIds.get(service.id) ?? [], companyEnvIds);
      // The copy adds an environment to every service of the source: the same rule as any change of a service.
      if (ctx.member === null || !canChange(ctx.member, 'services.manage', { before, after }, companyEnvIds)) {
        throw new ApiError('invalid_state', 'a service of the source environment is out of step with its checks', { field: 'params.id' });
      }
      await models.ServiceEnv.create({ orgId, serviceId: planned.serviceId, envId: row.id, baseUrl: planned.baseUrl, addressVia: planned.addressVia, enabled: planned.enabled }, { transaction });
    }
    const checks = await copyChecks(tenant, sources, source.id, row.id, ctx.body.copy.checks);
    const secrets = ctx.body.copy.secrets ? await copySecretValues(tenant, this.keyring, this.logger, source.id, row.id) : 0;
    const created = await reloadEnvironment(tenant, row.id);
    await ctx.audit.record({
      objectType: 'environment',
      objectId: created.id,
      envId: created.id,
      after: {
        ...environmentAudit(created),
        copy: { ...ctx.body.copy },
        services: rows.length,
        switched_off: rows.filter((r) => !r.enabled).length,
        checks_changed: checks,
        secret_values: secrets,
      },
    });
    return environmentView(created);
  }
}
