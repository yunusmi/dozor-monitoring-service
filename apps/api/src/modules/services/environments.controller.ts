// Environments of a company: list, create, change, copy with a dry run. Company-level actions of core (environments.*, view): a
// member limited to some environments is refused by the central check before a handler runs (Q-51 (2)).
import { Controller, Inject } from '@nestjs/common';
import { canChange, isProductionEnvironment } from '@dozor/core/config';
import { LIMITS } from '@dozor/contracts/common';
import { environmentsCopy, environmentsCreate, environmentsList } from '@dozor/contracts/environments';
import type { Keyring } from '@dozor/crypto/keyring';
import { ApiError, Ctx, FoundationError, KEYRING, LOGGER, type Logger, Reply, type RequestContext, Route } from '../../app/index.ts';
import { changedService, tenantOf } from './access.ts';
import { auditOfReport, copyChecks, copyReport, copyRules, copySecretValues, copySources, planCopy, planError, plannedRows, previewOf, sourceRules } from './copy.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { loadChecksOf } from '../checks/store.ts';
import { COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { enforceReach, hostsByCheck } from './reach.ts';
import { restorableUntil } from '@dozor/core/environments';
import { loadHolders, markArchived, restorableIds, restoreArchived, resolveIncidents } from './archive.ts';
import { environmentsArchived, environmentsDelete, environmentsRestore, environmentsUpdate } from './descriptors.ts';
import { checkNewEnvironment, checkRename, deletionRefusal } from './environment-rules.ts';
import { readSummaries } from './environments-summary.ts';
import { checkEnvIdsOf, companyEnvIds, loadEnvironment, loadEnvironments, loadServices, serialiseCompany, serviceIdsIn, type StoredEnvironment, type Tenant } from './store.ts';
import { environmentAudit, environmentView } from './view.ts';

const envNotFound = (): ApiError => new ApiError('not_found', 'no such environment');
const tooMany = (): ApiError => new ApiError('limit_reached', `a company has at most ${String(LIMITS.environments)} environments`);

async function reloadEnvironment(tenant: Tenant, id: string): Promise<StoredEnvironment> {
  const env = await loadEnvironment(tenant, id, 'none', 'all');
  if (env === null) throw new FoundationError('an environment written in this transaction is missing');
  return env;
}

@Controller()
export class EnvironmentsController {
  constructor(
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REALTIME) private readonly realtime: Realtime,
    @Inject(COUNT_SCAN_LIMIT) private readonly scanLimit: number,
  ) {}

  /** The live environments, each with its summary (S1, T-350): one statement counts them all, in the transaction of the list. */
  @Route(environmentsList)
  async list(@Ctx() ctx: RequestContext<typeof environmentsList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envs = await loadEnvironments(tenant);
    const summaries = await readSummaries(tenant, envs.map((env) => env.id));
    return envs.map((env) => {
      const summary = summaries.get(env.id.toLowerCase());
      if (summary === undefined) throw new FoundationError('an environment of the list has no summary');
      return { ...environmentView(env), summary };
    });
  }

  /** Archived environments with the time a restore is possible until (Q-65), for the screen that offers the restore. */
  @Route(environmentsArchived)
  async archived(@Ctx() ctx: RequestContext<typeof environmentsArchived>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const all = await loadEnvironments(tenant, false, 'all');
    // Only what a restore still accepts, judged by the database as the restore is (exactly at restorable_until it still works), so the
    // list stays small.
    const restorable = await restorableIds(tenant);
    return all.flatMap((env) => {
      if (env.archivedAt === null || !restorable.has(env.id.toLowerCase())) return [];
      return [{ ...environmentView(env), archived_at: env.archivedAt.toISOString(), restorable_until: new Date(restorableUntil(env.archivedAt.getTime())).toISOString() }];
    });
  }

  @Route(environmentsCreate)
  async create(@Ctx() ctx: RequestContext<typeof environmentsCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    const { name, key } = ctx.body;
    // Creations of one company one after the other: the name, key and count checks cannot both pass for two requests.
    await serialiseCompany(tenant);
    // Archived environments keep their name and key until they are deleted for good.
    const existing = await loadEnvironments(tenant, false, 'all');
    if (existing.filter((env) => env.archivedAt === null).length >= LIMITS.environments) throw tooMany();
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
    if (name !== stored.name) checkRename(name, (await loadEnvironments(tenant, false, 'all')).filter((env) => env.id !== stored.id));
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
    const all = await loadEnvironments(tenant, !dryRun, 'all');
    const existing = all.filter((env) => env.archivedAt === null);
    if (!dryRun && existing.length >= LIMITS.environments) throw tooMany();
    const sources = await copySources(tenant, source.id, !dryRun);
    const plan = planCopy(ctx.body, all, sources);
    const [first] = plan.errors;
    if (first !== undefined) throw planError(first);
    // T-179: the alert rules of the source, read after the company row (held by a copy, taken first by every writer of alert rules)
    // and, for a copy, held FOR SHARE until the COMMIT.
    const rules = await sourceRules(tenant, source.id, !dryRun);
    const report = copyReport(ctx.body.copy, rules);

    if (dryRun) {
      // Nothing is written; the preview is still an action of the company that the audit log shows.
      await ctx.audit.record({ action: 'environments.copy_preview', objectType: 'environment', objectId: source.id, envId: source.id, after: { dry_run: true, services: plan.summary.total, matched: plan.summary.matched, ...auditOfReport(report) } });
      return new Reply(200, previewOf(plan, report));
    }

    const oncallEnabled = ctx.body.copy.oncall ? source.oncallEnabled : false;
    // What the checks of the copied services reach before the copy: the limits of unconfirmed domains judge what is new (reach.ts).
    const checksBefore = await loadChecksOf(tenant, sources.map((s) => s.service.id));
    const reachBefore = hostsByCheck(checksBefore, new Map(sources.map((s) => [s.service.id, s.service])), existing.map((env) => env.id));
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
    // A rewritten address that is switched on moves the checks that run in the new environment onto its host (Q-06): judged as a
    // saved check is; a refusal fails the whole copy with the error of the checks module.
    const checksAfter = await loadChecksOf(tenant, sources.map((s) => s.service.id));
    await enforceReach(tenant, { candidates: checksAfter, hostsBefore: reachBefore, companyEnvIds, scan: this.scanLimit });
    const secrets = ctx.body.copy.secrets ? await copySecretValues(tenant, this.keyring, this.logger, source.id, row.id) : 0;
    if (report.rules.copied) {
      // The rules of the new environment are a change of `rules.manage` there (the rule of PUT /alert-rules); an admin of the company
      // always has it, so a refusal is a defect of the access data, not a choice.
      if (ctx.member === null || !canChange(ctx.member, 'rules.manage', { before: 'new', after: { kind: 'rule', envIds: [row.id] } }, companyEnvIds)) {
        throw new ApiError('forbidden', 'not allowed to copy the alert rules', { field: 'body.copy.rules' });
      }
      await copyRules(tenant, source.id, row.id);
    }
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
        ...auditOfReport(report),
      },
    });
    return { ...environmentView(created), report };
  }

  /**
   * Q-65: archive. Production never; 409 while an agent, or a member, invite or API token scope names only this environment. At
   * once the environment leaves every list (readers skip `archived_at`), its open incidents are resolved (`environment_archived`)
   * and the worker stops its checks. Scopes that also name other environments keep the id: it grants nothing while archived and is
   * there again after a restore.
   */
  @Route(environmentsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof environmentsDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    const { orgId } = tenant;
    await serialiseCompany(tenant);
    const env = await loadEnvironment(tenant, ctx.params.id, 'change');
    if (env === null) throw envNotFound();
    const refusal = deletionRefusal(env, env.id, await companyEnvIds(tenant), await loadHolders(tenant, ctx.now));
    // Clients switch on the field: `key` production, `agents` an agent, `env_scope` a member, invite or token.
    if (refusal === 'production') throw new ApiError('invalid_state', 'the production environment cannot be deleted', { field: 'key' });
    if (refusal === 'agent_only_here') throw new ApiError('conflict', 'an agent works only in this environment; move it first', { field: 'agents' });
    if (refusal === 'scope_only_here') throw new ApiError('conflict', 'a member, invite or API token is limited to this environment only; change it first', { field: 'env_scope' });
    // archived_at is the time of the database, the clock the restore and the scope janitor judge it by (T-296).
    await markArchived(tenant, env.id);
    const resolved = await resolveIncidents(tenant, env.id, ctx.now, ctx.member?.userId ?? null);
    await ctx.audit.record({ objectType: 'environment', objectId: env.id, envId: env.id, before: environmentAudit(env), after: { ...environmentAudit(env), archived: true, incidents_resolved: resolved.length } });
    for (const incident of resolved) {
      const data = { incident_id: incident.id, number: incident.number, status: 'resolved' as const, severity: incident.severity };
      this.realtime.publish(ctx, tenant, { type: 'incident.resolved', org_id: orgId, env_id: env.id, at: ctx.now.toISOString(), data });
    }
    // Subscriptions of the company are checked again: nobody keeps receiving events of an archived environment.
    this.realtime.accessChanged(ctx, orgId, null);
    return undefined;
  }

  /** Q-65 (5): within 30 days the environment comes back as it was; its resolved incidents stay resolved. */
  @Route(environmentsRestore)
  async restore(@Ctx() ctx: RequestContext<typeof environmentsRestore>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { orgId } = tenant;
    await serialiseCompany(tenant);
    const env = await loadEnvironment(tenant, ctx.params.id, 'change', 'all');
    if (env === null) throw envNotFound();
    if (env.archivedAt === null) throw new ApiError('invalid_state', 'the environment is not archived');
    // The window is judged by the database (T-296); the row is held since loadEnvironment, so the write below agrees with this check.
    if (!(await restorableIds(tenant)).has(env.id.toLowerCase())) throw new ApiError('invalid_state', 'the environment was archived more than 30 days ago');
    if ((await loadEnvironments(tenant)).length >= LIMITS.environments) throw tooMany();
    const liveBefore = await companyEnvIds(tenant);
    if (!(await restoreArchived(tenant, env.id))) throw new FoundationError('an environment found restorable in this transaction was not restored');
    // The checks that run in it again reach the addresses of its services again (Q-06): judged as a saved check is, a refusal fails
    // the restore with the error of the checks module.
    const affected = await loadChecksOf(tenant, await serviceIdsIn(tenant, [env.id]));
    const services = new Map((await loadServices(tenant, [...new Set(affected.map((check) => check.serviceId))])).map((service) => [service.id, service]));
    await enforceReach(tenant, { candidates: affected, hostsBefore: hostsByCheck(affected, services, liveBefore), companyEnvIds: await companyEnvIds(tenant), scan: this.scanLimit });
    const after = await reloadEnvironment(tenant, env.id);
    await ctx.audit.record({ objectType: 'environment', objectId: env.id, envId: env.id, before: { ...environmentAudit(env), archived: true }, after: environmentAudit(after) });
    this.realtime.accessChanged(ctx, orgId, null);
    return environmentView(after);
  }
}
