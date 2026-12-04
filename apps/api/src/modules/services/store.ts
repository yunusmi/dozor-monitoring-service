// Rows of environments, services, service_envs and service_deps in the transaction of the request. Locks follow backend.md:
// FOR KEY SHARE on a parent that an insert names, NO KEY UPDATE to serialise writers of a row whose key stays, FOR UPDATE only on a
// row that is deleted.
import type { DepEdge } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;
/** `change`: NO KEY UPDATE on the service row; `delete`: FOR UPDATE on it (its children go with it by the cascade). */
export type Lock = 'none' | 'change' | 'delete';

export interface StoredEnv {
  readonly envId: string;
  readonly baseUrl: string | null;
  readonly addressVia: 'cloud' | 'agent';
  readonly enabled: boolean;
}

export interface StoredDep {
  readonly dependsOnId: string;
  readonly source: 'manual' | 'traffic';
  readonly confirmedAt: Date | null;
}

export interface StoredService {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly ownerTeam: string | null;
  readonly managedBy: string | null;
  readonly createdAt: Date;
  /** Every row of service_envs, the switched off ones too: always a list, never "not loaded". */
  readonly envs: readonly StoredEnv[];
  readonly deps: readonly StoredDep[];
}

export interface StoredEnvironment {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly oncallEnabled: boolean;
  readonly copiedFrom: string | null;
  readonly createdAt: Date;
  /** Set while the environment is archived (Q-65): it is in no list and grants nothing until it is restored. */
  readonly archivedAt: Date | null;
}

const ENV_ATTRIBUTES = ['id', 'name', 'key', 'oncallEnabled', 'copiedFrom', 'createdAt', 'archivedAt'] as const;

/** `live`: environments that are not archived (every reader); `all`: also archived ones (name, key and restore checks). */
export type Which = 'live' | 'all';

type EnvRow = { id: string; name: string; key: string; oncallEnabled: boolean; copiedFrom: string | null; createdAt: Date; archivedAt: Date | null };
const toEnvironment = (row: EnvRow): StoredEnvironment => ({
  id: row.id,
  name: row.name,
  key: row.key,
  oncallEnabled: row.oncallEnabled,
  copiedFrom: row.copiedFrom,
  createdAt: row.createdAt,
  archivedAt: row.archivedAt,
});

/** The environments of the company, oldest first; `keyShare`: none of them is deleted until the transaction ends. */
export async function loadEnvironments(tenant: Tenant, keyShare = false, which: Which = 'live'): Promise<StoredEnvironment[]> {
  const { models, transaction } = tenant;
  const rows = await models.Environment.findAll({
    attributes: [...ENV_ATTRIBUTES],
    ...(which === 'live' ? { where: { archivedAt: null } } : {}),
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    transaction,
    ...(keyShare ? { lock: transaction.LOCK.KEY_SHARE } : {}),
  });
  return rows.map(toEnvironment);
}

/** The existing, not archived environments of the company: what every check of visibility and change is asked with. */
export async function companyEnvIds(tenant: Tenant, keyShare = false): Promise<string[]> {
  return (await loadEnvironments(tenant, keyShare)).map((env) => env.id);
}

/** One environment; `change`: NO KEY UPDATE (a PATCH, an archive, a restore), `share`: KEY SHARE. An archived one only with `all`. */
export async function loadEnvironment(tenant: Tenant, id: string, lock: 'none' | 'change' | 'share' = 'none', which: Which = 'live'): Promise<StoredEnvironment | null> {
  const { models, transaction } = tenant;
  const { LOCK } = transaction;
  const row = await models.Environment.findOne({
    where: which === 'live' ? { id, archivedAt: null } : { id },
    attributes: [...ENV_ATTRIBUTES],
    transaction,
    ...(lock === 'none' ? {} : { lock: lock === 'change' ? LOCK.NO_KEY_UPDATE : LOCK.KEY_SHARE }),
  });
  return row === null ? null : toEnvironment(row);
}

/**
 * NO KEY UPDATE on the row of the company: writers that decide on the whole company (an environment name or key, the dependency
 * graph of all services) run one after the other. It does not conflict with the KEY SHARE of the inserts of the same requests.
 */
export async function serialiseCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
}

/** FOR KEY SHARE on the row of the company, before an insert that names it (backend.md). */
export async function shareCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
}

function lockOf(tenant: Tenant, lock: Lock) {
  const { LOCK } = tenant.transaction;
  if (lock === 'none') return {};
  return { lock: lock === 'change' ? LOCK.NO_KEY_UPDATE : LOCK.UPDATE };
}

const SERVICE_ATTRIBUTES = ['id', 'name', 'type', 'ownerTeam', 'managedBy', 'createdAt'] as const;

/** Services with their environments and dependencies: those of `ids` (an array is IN), or all of the company. */
export async function loadServices(tenant: Tenant, ids?: readonly string[], lock: Lock = 'none'): Promise<StoredService[]> {
  const { models, transaction } = tenant;
  if (ids !== undefined && ids.length === 0) return [];
  const rows = await models.Service.findAll({
    attributes: [...SERVICE_ATTRIBUTES],
    ...(ids === undefined ? {} : { where: { id: [...ids] } }),
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    transaction,
    ...lockOf(tenant, lock),
  });
  return withChildren(tenant, rows);
}

export async function loadService(tenant: Tenant, id: string, lock: Lock = 'none'): Promise<StoredService | null> {
  const [service] = await loadServices(tenant, [id], lock);
  return service ?? null;
}

/** The columns of a services row that a StoredService carries. */
interface ServiceRow {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly ownerTeam: string | null;
  readonly managedBy: string | null;
  readonly createdAt: Date;
}

/** Adds the rows of service_envs and service_deps of these services (two queries, no N+1). */
export async function withChildren(tenant: Tenant, rows: readonly ServiceRow[]): Promise<StoredService[]> {
  if (rows.length === 0) return [];
  const { models, transaction } = tenant;
  const serviceId = rows.map((row) => row.id);
  const envRows = await models.ServiceEnv.findAll({ where: { serviceId }, order: [['envId', 'ASC']], transaction });
  const depRows = await models.ServiceDep.findAll({ where: { serviceId }, order: [['dependsOnId', 'ASC']], transaction });
  const envs = new Map<string, StoredEnv[]>();
  for (const row of envRows) {
    const list = envs.get(row.serviceId) ?? [];
    list.push({ envId: row.envId, baseUrl: row.baseUrl, addressVia: row.addressVia, enabled: row.enabled });
    envs.set(row.serviceId, list);
  }
  const deps = new Map<string, StoredDep[]>();
  for (const row of depRows) {
    const list = deps.get(row.serviceId) ?? [];
    list.push({ dependsOnId: row.dependsOnId, source: row.source, confirmedAt: row.confirmedAt });
    deps.set(row.serviceId, list);
  }
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    ownerTeam: row.ownerTeam,
    managedBy: row.managedBy,
    createdAt: row.createdAt,
    envs: envs.get(row.id) ?? [],
    deps: deps.get(row.id) ?? [],
  }));
}

/**
 * The own environments of the checks of each service (a check without its own list takes those of the service and adds nothing).
 * Read in the transaction of the change: what canChange calls `checkEnvIds`.
 */
export async function checkEnvIdsOf(tenant: Tenant, serviceIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (serviceIds.length === 0) return out;
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({ attributes: ['serviceId', 'envIds'], where: { serviceId: [...serviceIds] }, transaction });
  for (const row of rows) {
    const set = new Set(out.get(row.serviceId) ?? []);
    for (const envId of row.envIds ?? []) set.add(envId);
    out.set(row.serviceId, [...set].sort());
  }
  return out;
}

/** Every dependency edge of the company, as core reads them. */
export async function loadEdges(tenant: Tenant): Promise<DepEdge[]> {
  const { models, transaction } = tenant;
  const rows = await models.ServiceDep.findAll({ attributes: ['serviceId', 'dependsOnId', 'source', 'confirmedAt'], transaction });
  return rows.map((row) => ({ from: row.serviceId, to: row.dependsOnId, source: row.source, confirmed: row.source === 'manual' || row.confirmedAt !== null }));
}

/** Ids of the services that have a row of service_envs in one of these environments. */
export async function serviceIdsIn(tenant: Tenant, envIds: readonly string[]): Promise<string[]> {
  if (envIds.length === 0) return [];
  const { models, transaction } = tenant;
  const rows = await models.ServiceEnv.findAll({ attributes: ['serviceId'], where: { envId: [...envIds] }, transaction });
  return [...new Set(rows.map((row) => row.serviceId))];
}
