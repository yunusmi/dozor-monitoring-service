// POST /environments/{id}/copy (BUSINESS_LOGIC 2): the decision is planEnvironmentCopy of core, this file reads its input and applies
// it. Every service of the source environment gets a row in the new one: the rewritten address when the host matched and the new
// address passes as is, otherwise the source address copied as is and SWITCHED OFF, so that no check of the new environment calls a
// host of the source one before a person edited it ("marked for manual edit").
import { type CopyPlan, type CopyPlanError, planEnvironmentCopy } from '@dozor/core/config';
import type { Keyring } from '@dozor/crypto/keyring';
import { ApiError, FoundationError, type Logger } from '../../app/index.ts';
import { readValues, writeValue } from '../secrets/store.ts';
import { keyError, nameError } from './environment-rules.ts';
import { loadServices, serviceIdsIn, type StoredEnv, type StoredEnvironment, type StoredService, type Tenant } from './store.ts';

export interface CopyBody {
  readonly name: string;
  readonly key: string;
  readonly rewrite: { readonly from: string; readonly to: string };
  readonly copy: { readonly checks: boolean; readonly rules: boolean; readonly secrets: boolean; readonly oncall: boolean };
}

export interface CopySource {
  readonly service: StoredService;
  /** The row of the service in the source environment. */
  readonly env: StoredEnv;
}

/** The services of the source environment, by name; `lock`: NO KEY UPDATE on their rows (the copy adds rows to them). */
export async function copySources(tenant: Tenant, sourceEnvId: string, lock: boolean): Promise<CopySource[]> {
  const services = await loadServices(tenant, await serviceIdsIn(tenant, [sourceEnvId]), lock ? 'change' : 'none');
  const out: CopySource[] = [];
  for (const service of [...services].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const env = service.envs.find((row) => row.envId === sourceEnvId);
    if (env !== undefined) out.push({ service, env });
  }
  return out;
}

export function planCopy(body: CopyBody, existing: readonly StoredEnvironment[], sources: readonly CopySource[]): CopyPlan {
  return planEnvironmentCopy({
    name: body.name,
    key: body.key,
    existingEnvironments: existing.map((env) => ({ name: env.name, key: env.key })),
    rewrite: body.rewrite,
    flags: body.copy,
    services: sources.map((s) => ({ serviceId: s.service.id, serviceName: s.service.name, baseUrl: s.env.baseUrl, via: s.env.addressVia })),
  });
}

export function planError(error: CopyPlanError): ApiError {
  switch (error.field) {
    case 'name':
      return nameError(error.code);
    case 'key':
      return keyError(error.code);
    case 'rewrite':
      return new ApiError('validation_failed', `host rewrite: ${error.code}`, { field: 'body.rewrite' });
    default:
      return new ApiError('validation_failed', 'a copy flag is not valid', { field: 'body.copy' });
  }
}

/** The preview of a dry run: services with an address (one without has nothing to rewrite and is copied without it). */
export function previewOf(plan: CopyPlan) {
  const items = [];
  for (const item of plan.items) {
    if (item.from === null) continue;
    items.push({ service_id: item.serviceId, service_name: item.serviceName, from_url: item.from, to_url: item.to ?? item.from, matched: item.matched });
  }
  return { items };
}

export interface PlannedRow {
  readonly serviceId: string;
  readonly baseUrl: string | null;
  readonly addressVia: 'cloud' | 'agent';
  readonly enabled: boolean;
}

/** The rows of service_envs of the new environment, one per source service (the plan has its items in the same order). */
export function plannedRows(plan: CopyPlan, sources: readonly CopySource[]): PlannedRow[] {
  return sources.map((source, index) => {
    const item = plan.items[index];
    if (item?.serviceId !== source.service.id) throw new FoundationError('the copy plan is out of step with its sources');
    const clean = item.status === 'rewritten' && item.problems.length === 0 && item.to !== null;
    return {
      serviceId: source.service.id,
      baseUrl: clean ? item.to : source.env.baseUrl,
      addressVia: source.env.addressVia,
      enabled: source.env.enabled && !item.needsManualEdit,
    };
  });
}

/**
 * Checks of the copied services. `copy.checks`: a check with its own list that names the source environment also runs in the new
 * one. Without it, a check that follows its service (no own list) is pinned to the environments the service had before the copy, so
 * it does not start running in the new one. Answers how many checks changed.
 */
export async function copyChecks(tenant: Tenant, sources: readonly CopySource[], sourceEnvId: string, newEnvId: string, copyChecksFlag: boolean): Promise<number> {
  if (sources.length === 0) return 0;
  const { models, transaction } = tenant;
  const envsBefore = new Map(sources.map((s) => [s.service.id, s.service.envs.map((env) => env.envId)]));
  const rows = await models.Check.findAll({
    attributes: ['id', 'serviceId', 'envIds'],
    where: { serviceId: [...envsBefore.keys()] },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.NO_KEY_UPDATE,
  });
  let changed = 0;
  for (const row of rows) {
    let next: string[] | null = null;
    if (copyChecksFlag && row.envIds !== null && row.envIds.includes(sourceEnvId) && !row.envIds.includes(newEnvId)) next = [...row.envIds, newEnvId];
    if (!copyChecksFlag && row.envIds === null) next = envsBefore.get(row.serviceId) ?? null;
    if (next === null || next.length === 0) continue;
    await models.Check.update({ envIds: next }, { where: { id: row.id }, transaction });
    changed += 1;
  }
  return changed;
}

/**
 * `copy.secrets`: every value of the source environment is decrypted and encrypted again for the new one (the envelope is bound to
 * the environment). A value that cannot be read is skipped and reported by the secrets store; answers how many were copied.
 */
export async function copySecretValues(tenant: Tenant, keyring: Keyring, logger: Logger, sourceEnvId: string, newEnvId: string): Promise<number> {
  const { models, transaction } = tenant;
  const rows = await models.SecretValue.findAll({ attributes: ['secretId', 'notAfter'], where: { envId: sourceEnvId }, order: [['secretId', 'ASC']], transaction });
  let copied = 0;
  for (const row of rows) {
    const plain = (await readValues(tenant, keyring, logger, row.secretId, [sourceEnvId])).get(sourceEnvId);
    if (plain === undefined || plain === null) continue;
    await writeValue(tenant, keyring, row.secretId, newEnvId, plain.expose(), row.notAfter);
    copied += 1;
  }
  return copied;
}
