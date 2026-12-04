// SLOs (N1): list, create, change, error budget and burn rate. Seeing an SLO is `slo.view` (a member limited to some environments
// sees it, Q-51, and its budget only from the results of their environments); creating and changing is `slo.manage` (company-wide,
// so never for a limited member). Every number of the budget comes from @dozor/core/slo (budget.ts).
import { Controller, Inject, Module } from '@nestjs/common';
import { SloError } from '@dozor/core/slo';
import { slosBudget, slosCreate, slosList, slosUpdate } from '@dozor/contracts/slo';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, Ctx, decodeCursor, type RequestContext, Route, toPage, viewScope } from '../../app/index.ts';
import { budgetWindows, sloBudget, storedTargetMilli } from './budget.ts';
import { auditOf, envFilterFor, inputOf, type SloInput, sloFields, sloOf, storedCheckIds, type Viewer } from './rules.ts';
import { type EnvFilter, type SloStore, sqlSloStore, type StoredSlo, type Tenant } from './store.ts';

/** `SloStore`: the SQL one, a stand-in in tests. */
export const SLO_STORE = Symbol('dozor.slo.store');

const notFound = (): ApiError => new ApiError('not_found', 'no such SLO');

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.tenant;
}

function viewerOf(ctx: RequestContext): Viewer {
  // Every route here is for members only (session or bearer); anything else is refused, never treated as unlimited.
  if (ctx.member === null) throw new ApiError('forbidden', 'not allowed');
  return ctx.member;
}

/**
 * A viewing route (`slo.view`, reach `shown`): the foundation's `viewScope` for the member itself (the pipeline checks that it was
 * asked for a limited member). It refuses a member none of whose environments exists; the budget then filters per check.
 */
async function viewed(ctx: RequestContext, store: SloStore, t: Tenant): Promise<Viewer> {
  const member = viewerOf(ctx);
  if (ctx.action === null) throw new ApiError('forbidden', 'not allowed');
  // An unlimited member needs no environments: viewScope answers null for them without reading the list.
  viewScope(member, ctx.action, member.envScope === null ? [] : await store.companyEnvIds(t));
  return member;
}

@Controller()
export class SloController {
  constructor(@Inject(SLO_STORE) private readonly store: SloStore) {}

  @Route(slosList)
  async list(@Ctx() ctx: RequestContext<typeof slosList>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const rows = await this.store.page(t, decodeCursor(ctx.query.cursor), ctx.query.limit + 1);
    return toPage(rows, ctx.query.limit, (row) => ({ at: row.createdAt, id: row.id }), sloOf);
  }

  @Route(slosCreate)
  async create(@Ctx() ctx: RequestContext<typeof slosCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    viewerOf(ctx);
    const fields = await this.#fields(t, ctx.body, null);
    const row = await this.store.insert(t, uuidv7(ctx.now.getTime()), fields);
    await ctx.audit.record({ objectType: 'slo', objectId: row.id, after: auditOf(row) });
    return sloOf(row);
  }

  @Route(slosUpdate)
  async update(@Ctx() ctx: RequestContext<typeof slosUpdate>): Promise<unknown> {
    const t = tenantOf(ctx);
    viewerOf(ctx);
    const before = await this.store.find(t, ctx.params.id, true);
    if (before === null) throw notFound();
    const base = inputOf(before);
    const { name, service_ids: serviceIds, sli, target, window_days: windowDays } = ctx.body;
    const merged: SloInput = {
      name: name ?? base.name,
      service_ids: serviceIds ?? base.service_ids,
      sli: sli ?? base.sli,
      target: target ?? base.target,
      window_days: windowDays ?? base.window_days,
    };
    const fields = await this.#fields(t, merged, before);
    const row = await this.store.update(t, before.id, fields);
    await ctx.audit.record({ objectType: 'slo', objectId: row.id, before: auditOf(before), after: auditOf(row) });
    return sloOf(row);
  }

  @Route(slosBudget)
  async budget(@Ctx() ctx: RequestContext<typeof slosBudget>): Promise<unknown> {
    const t = tenantOf(ctx);
    const viewer = await viewed(ctx, this.store, t);
    const slo = await this.store.find(t, ctx.params.id, false);
    if (slo === null) throw notFound();
    let targetMilli: number;
    try {
      targetMilli = storedTargetMilli(slo.target);
    } catch (error) {
      if (error instanceof SloError) throw new ApiError('invalid_state', 'the target of this SLO has no error budget');
      throw error;
    }
    const { sli } = inputOf(slo);
    if (sli.kind === 'latency' && sli.threshold_ms === undefined) throw new ApiError('invalid_state', 'the SLI of this SLO has no threshold');
    const checkIds = storedCheckIds(slo);
    const query = { kind: sli.kind, checkIds, envs: await this.#envs(t, viewer, checkIds), thresholdMs: sli.threshold_ms ?? null };
    const windows = budgetWindows(ctx.now.getTime(), slo.windowDays);
    const counts = await this.store.windowCounts(t, query, windows);
    const burn = await this.store.burnCounts(t, query, windows.toMs);
    const answer = sloBudget(targetMilli, slo.windowDays, counts, burn);
    // core: no event in the window is "no data", never a full budget; the contract has no such answer (see the report of T-149).
    if (answer === null) throw new ApiError('invalid_state', 'the SLO has no data in its window yet');
    return answer;
  }

  async #fields(t: Tenant, input: SloInput, before: StoredSlo | null) {
    const services = await this.store.existingServices(t, input.service_ids);
    const checks = await this.store.checks(t, input.sli.check_ids);
    return sloFields(input, before, services, checks);
  }

  async #envs(t: Tenant, viewer: Viewer, checkIds: readonly string[]): Promise<EnvFilter> {
    if (viewer.envScope === null) return null;
    const checks = await this.store.checks(t, checkIds);
    const serviceEnvs = await this.store.serviceEnvIds(t, [...new Set(checks.map((c) => c.serviceId))]);
    return envFilterFor(viewer, checks, serviceEnvs, await this.store.companyEnvIds(t));
  }
}

@Module({ controllers: [SloController], providers: [{ provide: SLO_STORE, useValue: sqlSloStore }] })
class SloModule {}

export const apiModule = { name: 'slo', module: SloModule };
