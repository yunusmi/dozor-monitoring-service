// Rows of secrets and secret_values in the transaction of the request. Values are encrypted with the envelope of @dozor/crypto
// (purpose `secret-value`, bound to company, secret and environment) and decrypted only to check them, or once to read the expiry of a
// CA value saved before secret_values.not_after existed (see README.md).
import { DecryptError, decrypt, encrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import { Secret as Hidden } from '@dozor/crypto/redact';
import { Op, type Row, type TenantScope } from '@dozor/database/client';
import type { ApiModels, Logger } from '../../app/index.ts';
import { earliestExpiry, readCaBundle } from './ca.ts';
import type { StoredSecret } from './view.ts';

type Tenant = TenantScope<ApiModels>;
/**
 * `change`: FOR NO KEY UPDATE on the secret row only, for a PATCH. It serialises writers of the secret without conflicting with the FOR
 * KEY SHARE that the inserts of the request take on it. Its value rows are NOT locked: the deletion of an environment cascades into
 * them, and a PATCH that held them while it waits for KEY SHARE on the environments would deadlock against it.
 * `delete`: FOR UPDATE on the secret and its value rows, which are deleted (rule of backend.md).
 */
export type Lock = 'none' | 'change' | 'delete';

function lockOf(tenant: Tenant, lock: Lock) {
  const { LOCK } = tenant.transaction;
  if (lock === 'none') return {};
  return { lock: lock === 'change' ? LOCK.NO_KEY_UPDATE : LOCK.UPDATE };
}

const SECRET_ATTRIBUTES = ['id', 'name', 'type', 'updatedAt'] as const;

/** Secrets with the places of their values: all of the company (by name), or the one of this id. */
export async function loadSecrets(tenant: Tenant, id?: string, lock: Lock = 'none'): Promise<StoredSecret[]> {
  const { models, transaction } = tenant;
  const rows = await models.Secret.findAll({
    attributes: [...SECRET_ATTRIBUTES],
    ...(id === undefined ? {} : { where: { id } }),
    order: [['name', 'ASC']],
    transaction,
    ...lockOf(tenant, lock),
  });
  if (rows.length === 0) return [];
  const values = await models.SecretValue.findAll({
    attributes: ['secretId', 'envId', 'updatedAt'],
    // An array is IN for Sequelize.
    where: { secretId: rows.map((row) => row.id) },
    transaction,
    ...(lock === 'delete' ? lockOf(tenant, lock) : {}),
  });
  const bySecret = new Map<string, { envId: string | null; updatedAt: Date }[]>();
  for (const value of values) {
    const list = bySecret.get(value.secretId) ?? [];
    list.push({ envId: value.envId, updatedAt: value.updatedAt });
    bySecret.set(value.secretId, list);
  }
  return rows.map((row) => ({ id: row.id, name: row.name, type: row.type, updatedAt: row.updatedAt, values: bySecret.get(row.id) ?? [] }));
}

/**
 * The environments of the company that are not archived (Q-65: an archived one grants nothing, so no value is written for it and a
 * reader limited to it sees nothing there); `lock`: FOR KEY SHARE, so none is deleted while a value for one of them is written.
 */
export async function companyEnvIds(tenant: Tenant, lock: boolean): Promise<string[]> {
  const { models, transaction } = tenant;
  const rows = await models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction, ...(lock ? { lock: transaction.LOCK.KEY_SHARE } : {}) });
  return rows.map((row) => row.id);
}

/** The archived environments of the company (lower case). */
export async function archivedEnvIds(tenant: Tenant): Promise<ReadonlySet<string>> {
  const { models, transaction } = tenant;
  const rows = await models.Environment.findAll({ attributes: ['id'], where: { archivedAt: { [Op.ne]: null } }, transaction });
  return new Set(rows.map((row) => row.id.toLowerCase()));
}

export async function secretNameTaken(tenant: Tenant, name: string, exceptId?: string): Promise<boolean> {
  const { models, transaction } = tenant;
  const row = await models.Secret.findOne({ attributes: ['id'], where: { name }, transaction });
  return row !== null && row.id !== exceptId;
}

/**
 * FOR NO KEY UPDATE on the row of the company: creations of secrets of one company run one after the other, so the count of
 * MAX_SECRETS and the name check cannot both pass for two requests. It does not conflict with the KEY SHARE of the inserts.
 */
export async function lockCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
}

export async function countSecrets(tenant: Tenant): Promise<number> {
  return tenant.models.Secret.count({ transaction: tenant.transaction });
}

/** A stored value that cannot be read: said in the log by its place and the kind of failure, never with the value. */
function unreadable(logger: Logger, secretId: string, envId: string | null, error: unknown): void {
  logger.warn('secrets.value_unreadable', { object: 'secret', id: secretId, envId: envId ?? 'default', reason: error === null ? 'not_a_ca_bundle' : error instanceof DecryptError ? 'decrypt_failed' : 'read_failed' });
}

const contextOf = (orgId: string, secretId: string, envId: string | null) =>
  ({ purpose: 'secret-value', orgId, secretId, environmentId: envId }) as const;

/**
 * Writes the value of one environment (or the default): a new row, or the envelope of the existing one replaced. `notAfter` is the
 * earliest expiry of a `ca_cert` value as checkValue read it, null for every other type.
 */
export async function writeValue(tenant: Tenant, keyring: Keyring, secretId: string, envId: string | null, value: string, notAfter: Date | null): Promise<void> {
  const { models, transaction, orgId } = tenant;
  const valueEnc = encrypt(keyring, contextOf(orgId, secretId, envId), new Hidden(value));
  const [updated] = await models.SecretValue.update({ valueEnc, notAfter }, { where: { secretId, envId }, transaction });
  if (updated === 0) await models.SecretValue.create({ orgId, secretId, envId, valueEnc, notAfter }, { transaction });
}

/** The expiry of a value that stays while the secret changes its type: the reading of the new type, null unless it is `ca_cert`. */
export async function setNotAfter(tenant: Tenant, secretId: string, envId: string | null, notAfter: Date | null): Promise<void> {
  const { models, transaction } = tenant;
  await models.SecretValue.update({ notAfter }, { where: { secretId, envId }, transaction });
}

/**
 * The stored values of these environments, decrypted, for a check against a new type or a new name. The caller drops them at once.
 * A value that does not decrypt (a key that is gone, a damaged row) comes back as null: it cannot be judged, the caller refuses.
 */
export async function readValues(tenant: Tenant, keyring: Keyring, logger: Logger, secretId: string, envIds: readonly (string | null)[]): Promise<Map<string | null, Hidden<string> | null>> {
  const out = new Map<string | null, Hidden<string> | null>();
  if (envIds.length === 0) return out;
  const { models, transaction, orgId } = tenant;
  const rows = await models.SecretValue.findAll({ attributes: ['envId', 'valueEnc'], where: { secretId }, transaction });
  for (const row of rows) {
    if (!envIds.includes(row.envId)) continue;
    try {
      out.set(row.envId, decrypt(keyring, contextOf(orgId, secretId, row.envId), row.valueEnc));
    } catch (error) {
      unreadable(logger, secretId, row.envId, error);
      out.set(row.envId, null);
    }
  }
  return out;
}

/** A value row whose expiry is not stored yet. */
interface Missing {
  readonly id: string;
  readonly secretId: string;
  readonly envId: string | null;
}

/** The expiry of one stored CA value, read from its envelope; null (and a log line without the value) when it cannot be read. */
function readStoredExpiry(tenant: Tenant, keyring: Keyring, logger: Logger, row: Missing & { readonly valueEnc: Buffer }): Date | null {
  try {
    const reading = readCaBundle(decrypt(keyring, contextOf(tenant.orgId, row.secretId, row.envId), row.valueEnc).expose());
    if (reading.ok) return reading.expiresAt;
    unreadable(logger, row.secretId, row.envId, null);
  } catch (error) {
    unreadable(logger, row.secretId, row.envId, error);
  }
  return null;
}

/** A value row as the lazy fill reads it again. */
interface Stored extends Missing {
  readonly valueEnc: Buffer;
  readonly notAfter: Date | null;
}

/** A row of the raw re-read; anything else than the columns of secret_values is a fault of the database, not a value to guess at. */
function storedRow(row: Row): Stored {
  const { id, secret_id: secretId, env_id: envId, value_enc: valueEnc, not_after: notAfter } = row;
  if (typeof id !== 'string' || typeof secretId !== 'string' || (envId !== null && typeof envId !== 'string') || !Buffer.isBuffer(valueEnc) || (notAfter !== null && !(notAfter instanceof Date))) {
    throw new TypeError('secrets: unexpected row of secret_values');
  }
  return { id, secretId, envId, valueEnc, notAfter };
}

/**
 * The value rows of these ids whose secret is `ca_cert` now, without a lock, in ONE statement: a secret retyped since the first read (a
 * PATCH that committed in between) drops out here, so its value is not decrypted and read as certificates (no false not_a_ca_bundle).
 */
async function readStillCa(tenant: Tenant, ids: readonly string[]): Promise<Stored[]> {
  const rows = await tenant.query(
    `SELECT v.id, v.secret_id, v.env_id, v.value_enc, v.not_after
       FROM secret_values v
       JOIN secrets s ON s.org_id = v.org_id AND s.id = v.secret_id
      WHERE v.org_id = $1 AND v.id = ANY ($2::uuid[]) AND s.type = 'ca_cert'`,
    [tenant.orgId, [...ids]],
  );
  return rows.map(storedRow);
}

/** Rows per UPDATE of the lazy fill: 2 parameters each, far below the 65535 of the protocol (1000 secrets x 101 places at the most). */
const FILL_BATCH = 1000;

/**
 * The read expiries written back: one UPDATE ... FROM (VALUES ...) per FILL_BATCH rows, so a list that meets many legacy rows makes one
 * round trip, not one per row. It names only not_after (the touch trigger of 0003-03 keeps updated_at) and never replaces a date.
 */
async function writeExpiries(tenant: Tenant, rows: readonly { readonly id: string; readonly notAfter: Date }[]): Promise<void> {
  for (let start = 0; start < rows.length; start += FILL_BATCH) {
    const batch = rows.slice(start, start + FILL_BATCH);
    const tuples = batch.map((_, i) => `($${String(2 * i + 2)}::uuid, $${String(2 * i + 3)}::timestamptz)`).join(', ');
    await tenant.query(
      `UPDATE secret_values AS v SET not_after = u.column2
         FROM (VALUES ${tuples}) AS u
        WHERE v.org_id = $1 AND v.id = u.column1 AND v.not_after IS NULL`,
      [tenant.orgId, ...batch.flatMap((row) => [row.id, row.notAfter])],
    );
  }
}

/**
 * The expiries of CA values saved before secret_values.not_after (T-169), read once and written back in the transaction of the request.
 * The request never waits for a lock here: FOR SHARE SKIP LOCKED on the secrets that are still `ca_cert` (a writer of the secret holds
 * FOR NO KEY UPDATE until it commits, and a later one waits for this request, so the type cannot change under the write), then FOR NO KEY
 * UPDATE SKIP LOCKED on the value rows (a rotation in flight is skipped). A row that could not be locked is read again without a lock,
 * only while its secret is still `ca_cert` (readStillCa), answered and not written; the next list writes it. A row whose secret is no
 * longer `ca_cert` gives no date (the caller asked for a CA that is gone). The writes go out in one batch (writeExpiries).
 */
async function fillMissingExpiries(tenant: Tenant, keyring: Keyring, logger: Logger, missing: readonly Missing[]): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  if (missing.length === 0) return out;
  const { models, transaction } = tenant;
  const { LOCK } = transaction;
  const steady = await models.Secret.findAll({
    attributes: ['id'],
    where: { id: [...new Set(missing.map((row) => row.secretId))], type: 'ca_cert' },
    transaction,
    lock: LOCK.SHARE,
    skipLocked: true,
  });
  const steadyIds = new Set(steady.map((row) => row.id));
  const lockable = missing.filter((row) => steadyIds.has(row.secretId)).map((row) => row.id);
  const locked: Stored[] =
    lockable.length === 0
      ? []
      : await models.SecretValue.findAll({ attributes: ['id', 'secretId', 'envId', 'valueEnc', 'notAfter'], where: { id: lockable }, transaction, lock: LOCK.NO_KEY_UPDATE, skipLocked: true });
  const lockedIds = new Set(locked.map((row) => row.id));
  const rest = missing.filter((row) => !lockedIds.has(row.id)).map((row) => row.id);
  const unlocked = rest.length === 0 ? [] : await readStillCa(tenant, rest);
  const writes: { id: string; notAfter: Date }[] = [];
  for (const [rows, write] of [[locked, true], [unlocked, false]] as const) {
    for (const row of rows) {
      // Written by another request since the first read.
      if (row.notAfter !== null) {
        out.set(row.id, row.notAfter);
        continue;
      }
      const expiry = readStoredExpiry(tenant, keyring, logger, row);
      out.set(row.id, expiry);
      if (write && expiry !== null) writes.push({ id: row.id, notAfter: expiry });
    }
  }
  await writeExpiries(tenant, writes);
  return out;
}

/**
 * The earliest CA expiry of each `ca_cert` secret, over the values of the given environments (null in the list: the default value), from
 * secret_values.not_after without decrypting. Values are only stored after readCaBundle accepted them; a value saved before the column is
 * read once (fillMissingExpiries), one that does not decrypt or read any more gives no date.
 */
export async function caExpiries(tenant: Tenant, keyring: Keyring, logger: Logger, secrets: readonly { id: string; envIds: readonly (string | null)[] }[]): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  if (secrets.length === 0) return out;
  const { models, transaction } = tenant;
  const wanted = new Map(secrets.map((secret) => [secret.id, secret.envIds]));
  const rows = (await models.SecretValue.findAll({ attributes: ['id', 'secretId', 'envId', 'notAfter'], where: { secretId: [...wanted.keys()] }, transaction })).filter(
    (row) => wanted.get(row.secretId)?.includes(row.envId) ?? false,
  );
  const filled = await fillMissingExpiries(tenant, keyring, logger, rows.filter((row) => row.notAfter === null));
  const dates = new Map<string, (Date | null)[]>();
  for (const row of rows) dates.set(row.secretId, [...(dates.get(row.secretId) ?? []), row.notAfter ?? filled.get(row.id) ?? null]);
  for (const [secretId, list] of dates) out.set(secretId, earliestExpiry(list));
  return out;
}
