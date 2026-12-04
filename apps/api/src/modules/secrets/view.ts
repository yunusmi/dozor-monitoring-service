// A secret as the API answers it (`Secret` of @dozor/contracts/secrets) and as the audit log records it. Neither ever holds a value:
// the stored row of a value is read without its envelope everywhere except where it is checked or its CA expiry is read.
import { MAX_SECRET_ENVS } from '@dozor/contracts/secrets';
import { type EnvScope, shownValueEnvIds } from './access.ts';
import type { SecretType } from './values.ts';

/** The contract lists at most this many checks in `used_by`. */
export const MAX_USED_BY = 1000;

/** A stored secret with the places of its values (never the values). */
export interface StoredSecret {
  readonly id: string;
  readonly name: string;
  readonly type: SecretType;
  readonly updatedAt: Date;
  readonly values: readonly StoredValuePlace[];
}

export interface StoredValuePlace {
  /** null: the default value for all environments. */
  readonly envId: string | null;
  readonly updatedAt: Date;
}

/** The default value first, then the environments by id: the same secret always reads the same. */
export function orderEnvIds(envIds: readonly (string | null)[]): (string | null)[] {
  const unique = [...new Set(envIds)];
  return [...(unique.includes(null) ? [null] : []), ...unique.filter((id): id is string => id !== null).sort()];
}

/** The last change of the secret or of one of its values: a rotation changes only a value row. */
export function lastChange(secret: StoredSecret): Date {
  let last = secret.updatedAt.getTime();
  for (const value of secret.values) last = Math.max(last, value.updatedAt.getTime());
  return new Date(last);
}

export interface SecretView {
  readonly id: string;
  readonly name: string;
  readonly type: SecretType;
  readonly used_by: string[];
  readonly value_env_ids: (string | null)[];
  readonly updated_at: string;
  /**
   * The earliest end of validity of the certificates of a CA secret (the values the reader is shown), null otherwise.
   * REQUEST (T-033 report): `Secret` of @dozor/contracts has no such field yet, so the pipeline strips it from the answer until the
   * contract adds `ca_expires_at: Timestamp.nullable().optional()`.
   */
  readonly ca_expires_at: string | null;
}

export function secretView(secret: StoredSecret, usedBy: readonly string[], scope: EnvScope, caExpiresAt: Date | null): SecretView {
  return {
    id: secret.id,
    name: secret.name,
    type: secret.type,
    used_by: [...new Set(usedBy)].sort().slice(0, MAX_USED_BY),
    value_env_ids: orderEnvIds(shownValueEnvIds(scope, secret.values.map((value) => value.envId))).slice(0, MAX_SECRET_ENVS),
    updated_at: lastChange(secret).toISOString(),
    ca_expires_at: secret.type === 'ca_cert' && caExpiresAt !== null ? caExpiresAt.toISOString() : null,
  };
}

/**
 * The audit snapshot of a secret: name, type and the environments that have a value. `replaced` lists the environments whose value a
 * request wrote (`'default'` for the default value), so a rotation is visible in the log without any value.
 */
export function secretAudit(secret: Pick<StoredSecret, 'id' | 'name' | 'type' | 'values'>, replaced?: readonly (string | null)[]): Record<string, unknown> {
  return {
    id: secret.id,
    name: secret.name,
    type: secret.type,
    environments: orderEnvIds(secret.values.map((value) => value.envId)).map((envId) => envId ?? 'default'),
    ...(replaced === undefined ? {} : { rotated: orderEnvIds(replaced).map((envId) => envId ?? 'default') }),
  };
}
