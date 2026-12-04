// Secrets a check references as `{secret: name}` (contracts, check-config.ts): the field of the config that names them, the type each
// field takes (T-024 round 4), the rows locked so that a save and a rename, retype or rotation of the secret cannot both pass their
// checks (T-033 review C), the rule for members limited to some environments (Q-58, open: see LIMITED_SECRET_RULE) and, for headers,
// whether the stored values can be sent in a header at all. A value is decrypted only to judge it or to run a test, and never leaves
// this file except to the checker of a test run.
import type { Keyring } from '@dozor/crypto/keyring';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import { ApiError, type Logger } from '../../app/index.ts';
import { unusableInHeader } from '../secrets/header-rule.ts';
import { readValues } from '../secrets/store.ts';
import type { SecretType } from '../secrets/values.ts';
import type { Tenant } from './store.ts';

/** Where a config names a secret. `field`: the key of the config (`password`, `ca`, `auth`, `token`) or `header`. */
export interface SecretRef {
  readonly name: string;
  readonly field: string;
  /** Path of the request field, `body.config.headers.0.secret`. */
  readonly path: string;
  /** The prefix sent before the value (headers only). */
  readonly prefix: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function refOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const name = value['secret'];
  return typeof name === 'string' ? name : null;
}

/**
 * Every reference of a config as the contract parsed it: a top-level `{secret}` object, and the secret headers of an HTTP check. The
 * contract allows a reference nowhere else (a stricter shape than the `$.**.secret` that the secrets module reads, which stays right).
 */
export function secretRefs(config: unknown, base = 'body.config'): SecretRef[] {
  if (!isRecord(config)) return [];
  const refs: SecretRef[] = [];
  for (const [key, value] of Object.entries(config)) {
    const name = refOf(value);
    if (name !== null) refs.push({ name, field: key, path: `${base}.${key}.secret`, prefix: null });
    if (key === 'headers' && Array.isArray(value)) {
      value.forEach((header: unknown, index) => {
        const headerName = refOf(header);
        if (headerName === null || !isRecord(header)) return;
        const prefix = header['prefix'];
        refs.push({ name: headerName, field: 'header', path: `${base}.headers.${String(index)}.secret`, prefix: typeof prefix === 'string' ? prefix : '' });
      });
    }
  }
  return refs;
}

/**
 * The type each referenced field takes (T-024 round 4): `auth` of rabbitmq and kafka a `login` secret (`username:password`), `token`
 * of k8s a `token`, every `ca` a `ca_cert`. A password and a header take one line of text: `password`, `token` or `login`, never a CA
 * bundle (a choice of T-166: a CA is never a credential, and a header could not carry its line breaks).
 */
const CREDENTIAL: readonly SecretType[] = ['password', 'token', 'login'];
export function allowedTypes(kind: string, field: string): readonly SecretType[] {
  if (field === 'ca') return ['ca_cert'];
  if (field === 'auth' && (kind === 'rabbitmq' || kind === 'kafka')) return ['login'];
  if (field === 'token' && kind === 'k8s') return ['token'];
  return CREDENTIAL;
}

/**
 * Q-58 is OPEN: may a member limited to some environments reference a secret whose value is company-wide (the default value), while
 * the host of the check is their own? The value would be sent to that host. Until the owner answers, the strict reading is taken and
 * named here, never assumed silently:
 *  - `env_values_only`: a limited caller references a secret only when it has a value of its OWN for every environment the check runs
 *    in (it never falls back to the default value of the company);
 *  - `any` (the alternative): every secret of the company, as for an unlimited caller.
 */
export type LimitedSecretRule = 'env_values_only' | 'any';
export const LIMITED_SECRET_RULE: LimitedSecretRule = 'env_values_only';

export interface ReferencedSecret {
  readonly id: string;
  readonly name: string;
  readonly type: SecretType;
  /** Places of the stored values; null: the default value. */
  readonly valueEnvIds: readonly (string | null)[];
}

/**
 * The referenced secrets, locked FOR SHARE (which also holds FOR KEY SHARE): a secret PATCH takes NO KEY UPDATE on the row, so a
 * rename, a retype or a rotation waits for this transaction and then sees the new reference, and a deletion waits too. Ordered by
 * name, so two saves lock in the same order. A name that is not a secret of the company is refused (a reference that could never
 * run), a field of the wrong type too.
 */
export async function lockReferenced(tenant: Tenant, kind: string, refs: readonly SecretRef[]): Promise<Map<string, ReferencedSecret>> {
  const out = new Map<string, ReferencedSecret>();
  if (refs.length === 0) return out;
  const { models, transaction } = tenant;
  const names = [...new Set(refs.map((ref) => ref.name))].sort();
  const rows = await models.Secret.findAll({ attributes: ['id', 'name', 'type'], where: { name: names }, order: [['name', 'ASC']], transaction, lock: transaction.LOCK.SHARE });
  const values = rows.length === 0 ? [] : await models.SecretValue.findAll({ attributes: ['secretId', 'envId'], where: { secretId: rows.map((row) => row.id) }, transaction });
  for (const row of rows) {
    out.set(row.name, { id: row.id, name: row.name, type: row.type, valueEnvIds: values.filter((v) => v.secretId === row.id).map((v) => v.envId) });
  }
  for (const ref of refs) {
    const secret = out.get(ref.name);
    if (secret === undefined) throw new ApiError('validation_failed', 'no secret of this name', { field: ref.path });
    if (!allowedTypes(kind, ref.field).includes(secret.type)) throw new ApiError('validation_failed', `this field takes a secret of the type ${allowedTypes(kind, ref.field).join(' or ')}`, { field: ref.path });
  }
  return out;
}

/** The place of the value a run in this environment uses: its own value, else the default one, else none. */
export function valuePlace(secret: ReferencedSecret, envId: string): string | null | undefined {
  if (secret.valueEnvIds.includes(envId)) return envId;
  return secret.valueEnvIds.includes(null) ? null : undefined;
}

/**
 * Q-58 for a caller limited to some environments (`scope` not null): see LIMITED_SECRET_RULE. `runEnvIds` are the environments the
 * check runs in (for a test: the one environment of the run).
 */
export function assertLimitedMayUse(scope: readonly string[] | null, refs: readonly SecretRef[], secrets: ReadonlyMap<string, ReferencedSecret>, runEnvIds: readonly string[], rule: LimitedSecretRule = LIMITED_SECRET_RULE): void {
  if (scope === null || rule === 'any') return;
  for (const ref of refs) {
    const secret = secrets.get(ref.name);
    const own = secret !== undefined && runEnvIds.length > 0 && runEnvIds.every((envId) => secret.valueEnvIds.includes(envId));
    if (!own) {
      throw new ApiError('env_scope_denied', 'with access limited to some environments a check uses only secrets with a value of its own environments', { field: ref.path });
    }
  }
}

/**
 * The values of the headers of an HTTP check must be header values (one line of latin-1) behind their prefixes, in every environment
 * the check runs in: otherwise every run would be refused (the same rule the secrets module applies when a value is saved, T-034).
 * A value that cannot be decrypted cannot be judged and is refused too.
 */
export async function assertHeadersUsable(
  tenant: Tenant,
  keyring: Keyring,
  logger: Logger,
  refs: readonly SecretRef[],
  secrets: ReadonlyMap<string, ReferencedSecret>,
  runEnvIds: readonly string[],
): Promise<void> {
  for (const ref of refs) {
    if (ref.field !== 'header') continue;
    const secret = secrets.get(ref.name);
    if (secret === undefined) continue;
    const places = [...new Set(runEnvIds.map((envId) => valuePlace(secret, envId)).filter((place): place is string | null => place !== undefined))];
    const values = await readValues(tenant, keyring, logger, secret.id, places);
    for (const place of places) {
      const value = values.get(place) ?? null;
      if (value === null) throw new ApiError('validation_failed', 'a stored value of this secret cannot be read', { field: ref.path });
      if (unusableInHeader(value.expose(), ref.prefix ?? '')) {
        throw new ApiError('validation_failed', 'a value of this secret cannot be sent in an HTTP header (one line of printable latin-1)', { field: ref.path });
      }
    }
  }
}

/** The values of one environment for a test run, by name. A reference without a value there is refused before anything runs. */
export async function valuesForRun(
  tenant: Tenant,
  keyring: Keyring,
  logger: Logger,
  refs: readonly SecretRef[],
  secrets: ReadonlyMap<string, ReferencedSecret>,
  envId: string,
): Promise<Map<string, Hidden<string>>> {
  const out = new Map<string, Hidden<string>>();
  for (const ref of refs) {
    const secret = secrets.get(ref.name);
    if (secret === undefined || out.has(ref.name)) continue;
    const place = valuePlace(secret, envId);
    if (place === undefined) throw new ApiError('validation_failed', 'the secret has no value for this environment', { field: ref.path });
    const value = (await readValues(tenant, keyring, logger, secret.id, [place])).get(place) ?? null;
    if (value === null) throw new ApiError('validation_failed', 'a stored value of this secret cannot be read', { field: ref.path });
    out.set(ref.name, value);
  }
  return out;
}
