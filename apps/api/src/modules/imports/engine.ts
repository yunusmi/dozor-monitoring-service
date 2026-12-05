// Creates what a source parser planned, with the rules of the modules that own the objects: every service goes through the create
// handler of the services module and every check through the create handler of the checks module (contract parse, canChange, the
// address rules, the plan limit of checks per service, the limits of unconfirmed domains Q-06 with the company row held, the SSL checks
// of https hosts, the audit entries). Nothing of a business rule is repeated here.
//
// One planned service (with its checks) is one savepoint: it is created whole or not at all, and a refusal (ApiError of a handler,
// a body its contract refuses, or the unique index of service names hit by a concurrent import) becomes a skip with the reason, never
// a failure of the import. Any other error fails the request, and with it the whole transaction: nothing of the import stays.
// A dry run does exactly the same inside one more savepoint that is always rolled back: the preview is what an apply would create
// at this moment, judged by the same code, and nothing of it stays.
import { type checksCreate, CreateCheckRequest } from '@dozor/contracts/checks';
import { CreateServiceRequest, type servicesCreate } from '@dozor/contracts/services';
import { isProductionEnvironment } from '@dozor/core/config';
import { DbError } from '@dozor/database/client';
import { ApiError, FoundationError, type RequestContext } from '../../app/index.ts';
import { loadChecksOf } from '../checks/store.ts';
import { loadEnvironments, type Tenant } from '../services/store.ts';
import { checkCall, contractReason, idOf, type Mapped, Refusal, reasonOf, type Run, serviceCall } from './calls.ts';
import type { Discovery, PlannedService, Skip } from './model.ts';
import { createOnCall, type OnCallCreators } from './oncall.ts';

/** The handlers of the owning modules that create objects (module.ts makes them: ServicesController, ChecksController, on-call). */
export interface Creators {
  readonly services: { create(ctx: RequestContext<typeof servicesCreate>): Promise<unknown> };
  readonly checks: { create(ctx: RequestContext<typeof checksCreate>): Promise<unknown> };
  readonly oncall: OnCallCreators;
}

/**
 * Two imports of one company at once can both pass the name check of the services handler and meet at the unique index: the later
 * one gets this database error from its savepoint, which is the same refusal as the handler's own conflict.
 */
const SERVICE_NAME_TAKEN = 'a service with this name exists';
const isNameRace = (error: unknown): error is DbError => error instanceof DbError && error.code === 'unique_violation' && error.constraint === 'services_name_key';

export interface Outcome {
  readonly mapped: readonly Mapped[];
  readonly skipped: readonly Skip[];
  /** How many objects of each target were created (`service`, `check:http`, `schedule`, ...). */
  readonly created: Readonly<Record<string, number>>;
}

class DryRunDone extends Error {
  override readonly name = 'DryRunDone';
  readonly outcome: Outcome;

  constructor(outcome: Outcome) {
    super('dry run');
    this.outcome = outcome;
  }
}

/**
 * The environment imported objects go to. PRODUCT DECISION (Q3 mockup: "Перенести в production"; the contract has no environment
 * field): the production environment of the company as core names it (isProductionEnvironment). A company without a live one cannot
 * import.
 */
export async function targetEnvironment(tenant: Tenant): Promise<string> {
  const production = (await loadEnvironments(tenant)).find((env) => isProductionEnvironment({ name: env.name, key: env.key }));
  if (production === undefined) throw new ApiError('invalid_state', 'the company has no production environment to import into');
  return production.id;
}

const add = (created: Record<string, number>, target: string, n = 1): void => {
  created[target] = (created[target] ?? 0) + n;
};

async function createService(run: Run, creators: Creators, envId: string, plan: PlannedService): Promise<{ readonly serviceId: string; readonly kinds: readonly string[] }> {
  const body = CreateServiceRequest.safeParse({ name: plan.name, type: plan.type, envs: [{ env_id: envId, base_url: plan.baseUrl, enabled: true }] });
  if (!body.success) throw new Refusal(contractReason('service', body.error.issues));
  const checks = plan.checks.map((check) => {
    const parsed = CreateCheckRequest.safeParse(check.body);
    if (!parsed.success) throw new Refusal(contractReason('check', parsed.error.issues));
    return parsed.data;
  });
  const serviceId = idOf(await creators.services.create(serviceCall(run, body.data)));
  for (const check of checks) await creators.checks.create(checkCall(run, serviceId, check));
  // What really exists now: the planned checks and the SSL checks the checks module added for https hosts.
  const kinds = (await loadChecksOf(run.tenant, [serviceId])).map((check) => check.kind);
  return { serviceId, kinds };
}

async function createAll(run: Run, creators: Creators, discovery: Discovery): Promise<Outcome> {
  const envId = await targetEnvironment(run.tenant);
  const mapped: Mapped[] = [];
  const skipped: Skip[] = [...discovery.skipped];
  const created: Record<string, number> = {};
  const serviceIds = new Map<string, string>();
  for (const plan of discovery.services) {
    let done: { readonly serviceId: string; readonly kinds: readonly string[] };
    try {
      done = await run.tenant.savepoint(() => createService(run, creators, envId, plan));
    } catch (error) {
      if (isNameRace(error)) {
        for (const object of plan.from) skipped.push({ ...object, reason: SERVICE_NAME_TAKEN });
        continue;
      }
      if (!(error instanceof ApiError) && !(error instanceof Refusal)) throw error;
      for (const object of plan.from) skipped.push({ ...object, reason: reasonOf(error) });
      continue;
    }
    serviceIds.set(plan.name, done.serviceId);
    for (const object of plan.from) mapped.push({ ...object, target: 'service' });
    add(created, 'service');
    const planned = new Map<string, number>();
    for (const check of plan.checks) {
      const kind = typeof check.body['kind'] === 'string' ? check.body['kind'] : 'check';
      planned.set(kind, (planned.get(kind) ?? 0) + 1);
      for (const object of check.from) mapped.push({ ...object, target: `check:${kind}` });
    }
    // Checks the owning module added by itself (the SSL check of an https host) belong to the first object the service was made of.
    const counts = new Map<string, number>();
    for (const kind of done.kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    const [first] = plan.from;
    for (const [kind, count] of counts) {
      add(created, `check:${kind}`, count);
      if (count > (planned.get(kind) ?? 0) && first !== undefined) mapped.push({ ...first, target: `check:${kind}` });
    }
  }
  const oncall = await createOnCall(run, creators.oncall, discovery, serviceIds);
  mapped.push(...oncall.mapped);
  skipped.push(...oncall.skipped);
  for (const [target, count] of Object.entries(oncall.created)) add(created, target, count);
  return { mapped, skipped, created };
}

/** Creates the planned objects (`apply`), or judges them and rolls everything back (`dry_run`). */
export async function execute(run: Run, creators: Creators, discovery: Discovery, mode: 'dry_run' | 'apply'): Promise<Outcome> {
  if (mode === 'apply') return createAll(run, creators, discovery);
  try {
    await run.tenant.savepoint(async () => {
      throw new DryRunDone(await createAll(run, creators, discovery));
    });
  } catch (error) {
    if (error instanceof DryRunDone) return error.outcome;
    throw error;
  }
  throw new FoundationError('a dry run must end with its rollback');
}
