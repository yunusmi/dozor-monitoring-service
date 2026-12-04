// Rows of secrets and secret_values in the transaction of the request. Values are encrypted with the envelope of @dozor/crypto
// (purpose `secret-value`, bound to company, secret and environment) and decrypted only to check them or to read a CA expiry.
import { decrypt, encrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import { Secret as Hidden } from '@dozor/crypto/redact';
import type { TenantScope } from '@dozor/database/client';
import { Op } from 'sequelize';
import type { ApiModels } from '../../app/index.ts';
import { earliestExpiry, readCaBundle } from './ca.ts';
import type { StoredSecret } from './view.ts';

type Tenant = TenantScope<ApiModels>;
export type Lock = 'none' | 'update';

const SECRET_ATTRIBUTES = ['id', 'name', 'type', 'updatedAt'] as const;

/** Secrets with the places of their values: all of the company (by name), or the one of this id. */
export async function loadSecrets(tenant: Tenant, id?: string, lock: Lock = 'none'): Promise<StoredSecret[]> {
  const { models, transaction } = tenant;
  const rows = await models.Secret.findAll({
    attributes: [...SECRET_ATTRIBUTES],
    ...(id === undefined ? {} : { where: { id } }),
    order: [['name', 'ASC']],
    transaction,
    ...(lock === 'update' ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (rows.length === 0) return [];
  const values = await models.SecretValue.findAll({
    attributes: ['secretId', 'envId', 'updatedAt'],
    where: { secretId: { [Op.in]: rows.map((row) => row.id) } },
    transaction,
    ...(lock === 'update' ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  const bySecret = new Map<string, { envId: string | null; updatedAt: Date }[]>();
  for (const value of values) {
    const list = bySecret.get(value.secretId) ?? [];
    list.push({ envId: value.envId, updatedAt: value.updatedAt });
    bySecret.set(value.secretId, list);
  }
  return rows.map((row) => ({ id: row.id, name: row.name, type: row.type, updatedAt: row.updatedAt, values: bySecret.get(row.id) ?? [] }));
}

/** The environments of the company, locked against deletion while a value for one of them is written. */
export async function companyEnvIds(tenant: Tenant, lock: boolean): Promise<string[]> {
  const { models, transaction } = tenant;
  const rows = await models.Environment.findAll({ attributes: ['id'], transaction, ...(lock ? { lock: transaction.LOCK.SHARE } : {}) });
  return rows.map((row) => row.id);
}

export async function secretNameTaken(tenant: Tenant, name: string, exceptId?: string): Promise<boolean> {
  const { models, transaction } = tenant;
  const row = await models.Secret.findOne({ attributes: ['id'], where: { name, ...(exceptId === undefined ? {} : { id: { [Op.ne]: exceptId } }) }, transaction });
  return row !== null;
}

export async function countSecrets(tenant: Tenant): Promise<number> {
  return tenant.models.Secret.count({ transaction: tenant.transaction });
}

const contextOf = (orgId: string, secretId: string, envId: string | null) =>
  ({ purpose: 'secret-value', orgId, secretId, environmentId: envId }) as const;

/** Writes the value of one environment (or the default): a new row, or the envelope of the existing one replaced. */
export async function writeValue(tenant: Tenant, keyring: Keyring, secretId: string, envId: string | null, value: string): Promise<void> {
  const { models, transaction, orgId } = tenant;
  const valueEnc = encrypt(keyring, contextOf(orgId, secretId, envId), new Hidden(value));
  const [updated] = await models.SecretValue.update({ valueEnc }, { where: { secretId, envId }, transaction });
  if (updated === 0) await models.SecretValue.create({ orgId, secretId, envId, valueEnc }, { transaction });
}

/**
 * The stored values of these environments, decrypted, for a check against a new type or a new name. The caller drops them at once.
 * A value that does not decrypt (a key that is gone, a damaged row) comes back as null: it cannot be judged, the caller refuses.
 */
export async function readValues(tenant: Tenant, keyring: Keyring, secretId: string, envIds: readonly (string | null)[]): Promise<Map<string | null, Hidden<string> | null>> {
  const out = new Map<string | null, Hidden<string> | null>();
  if (envIds.length === 0) return out;
  const { models, transaction, orgId } = tenant;
  const rows = await models.SecretValue.findAll({ attributes: ['envId', 'valueEnc'], where: { secretId }, transaction });
  for (const row of rows) {
    if (!envIds.includes(row.envId)) continue;
    try {
      out.set(row.envId, decrypt(keyring, contextOf(orgId, secretId, row.envId), row.valueEnc));
    } catch {
      out.set(row.envId, null);
    }
  }
  return out;
}

/**
 * The earliest CA expiry of each `ca_cert` secret, over the values of the given environments (null in the list: the default value).
 * Values are only stored after readCaBundle accepted them; one that does not decrypt or read any more gives no date.
 */
export async function caExpiries(tenant: Tenant, keyring: Keyring, secrets: readonly { id: string; envIds: readonly (string | null)[] }[]): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  if (secrets.length === 0) return out;
  const { models, transaction, orgId } = tenant;
  const wanted = new Map(secrets.map((secret) => [secret.id, secret.envIds]));
  const rows = await models.SecretValue.findAll({ attributes: ['secretId', 'envId', 'valueEnc'], where: { secretId: { [Op.in]: [...wanted.keys()] } }, transaction });
  const dates = new Map<string, (Date | null)[]>();
  for (const row of rows) {
    if (!(wanted.get(row.secretId)?.includes(row.envId) ?? false)) continue;
    let expiresAt: Date | null = null;
    try {
      const reading = readCaBundle(decrypt(keyring, contextOf(orgId, row.secretId, row.envId), row.valueEnc).expose());
      expiresAt = reading.ok ? reading.expiresAt : null;
    } catch {
      expiresAt = null;
    }
    dates.set(row.secretId, [...(dates.get(row.secretId) ?? []), expiresAt]);
  }
  for (const [secretId, list] of dates) out.set(secretId, earliestExpiry(list));
  return out;
}
