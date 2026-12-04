// Rows of domain_verifications as the module reads them, and the locks of backend.md: the company row with NO KEY UPDATE to
// serialise the creations of one company (the count and the duplicate check cannot both pass for two requests), FOR KEY SHARE before
// an insert that names the company (the audit entry), the domain row with NO KEY UPDATE for a check (only non-key columns change)
// and FOR UPDATE for a deletion.
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;
export type RowLock = 'none' | 'check' | 'delete';

export interface StoredDomain {
  readonly id: string;
  readonly domain: string;
  readonly method: 'dns' | 'file';
  readonly challenge: string;
  readonly verifiedAt: Date | null;
  readonly lastCheckedAt: Date | null;
  readonly createdAt: Date;
}

const ATTRIBUTES = ['id', 'domain', 'method', 'challenge', 'verifiedAt', 'lastCheckedAt', 'createdAt'];

function stored(row: StoredDomain): StoredDomain {
  return {
    id: row.id,
    domain: row.domain,
    method: row.method,
    challenge: row.challenge,
    verifiedAt: row.verifiedAt,
    lastCheckedAt: row.lastCheckedAt,
    createdAt: row.createdAt,
  };
}

export async function serialiseCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
}

export async function shareCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
}

/** Every domain of the company, by name. */
export async function loadDomains(tenant: Tenant): Promise<StoredDomain[]> {
  const { models, transaction } = tenant;
  const rows = await models.DomainVerification.findAll({ attributes: ATTRIBUTES, order: [['domain', 'ASC']], transaction });
  return rows.map(stored);
}

export async function loadDomain(tenant: Tenant, id: string, lock: RowLock): Promise<StoredDomain | null> {
  const { models, transaction } = tenant;
  const { LOCK } = transaction;
  const row = await models.DomainVerification.findOne({
    where: { id },
    attributes: ATTRIBUTES,
    transaction,
    ...(lock === 'check' ? { lock: LOCK.NO_KEY_UPDATE } : lock === 'delete' ? { lock: LOCK.UPDATE } : {}),
  });
  return row === null ? null : stored(row);
}
