import { z } from 'zod';
import { LIMITS, NONE, SecretValue, parseLoginSecret, NoContent, SecretName, Timestamp, USER, Uuid, defineEndpoint, list } from '../common/index.ts';

export const SECRET_TYPES = ['password', 'login', 'token', 'ca_cert'] as const;
export const SecretType = z.enum(SECRET_TYPES);
/** One value per environment plus the default (`null`). */
export const MAX_SECRET_ENVS = LIMITS.environments + 1;

/**
 * A secret as the API shows it. There is deliberately no field for the value: it is write-only. `value_env_ids`
 * lists the environments that have a value (`null` = the default value for all environments).
 */
export const Secret = z.object({
  id: Uuid,
  name: SecretName,
  type: SecretType,
  used_by: list(Uuid, 1000),
  value_env_ids: list(Uuid.nullable(), MAX_SECRET_ENVS),
  /** The earliest end of validity of a `ca_cert` secret's certificates (null for other types or when unreadable). */
  ca_expires_at: Timestamp.nullable().optional(),
  updated_at: Timestamp,
});

/** Write-only: the value of a secret for an environment (`null` = default). */
export const SecretValueInput = z.strictObject({ env_id: Uuid.nullable(), value: SecretValue });
/** A value of a `login` secret is `username:password` (no colon in the user name); other types take any value. */
const loginValuesFit = (c: { type?: string | undefined; values?: readonly { value: string }[] | undefined }): boolean =>
  c.type !== 'login' || (c.values ?? []).every((v) => parseLoginSecret(v.value) !== null);
const loginIssue = { message: 'a login secret is username:password (no colon in the user name, both parts not empty)', path: ['values'] };
export const CreateSecretRequest = z
  .strictObject({
    name: SecretName,
    type: SecretType,
    values: z.array(SecretValueInput).min(1).max(MAX_SECRET_ENVS),
  })
  .check(z.refine(loginValuesFit, loginIssue));
export const UpdateSecretRequest = z
  .strictObject({
    name: SecretName.optional(),
    type: SecretType.optional(),
    values: z.array(SecretValueInput).min(1).max(MAX_SECRET_ENVS).optional(),
  })
  .check(z.refine(loginValuesFit, loginIssue));

const IdParams = z.strictObject({ id: Uuid });

/** Secrets (names and types, never values) */
// minRole 'admin' of this endpoint is provisional: a product question for the owner (Q-54), not decided here.
export const secretsList = defineEndpoint({ ...NONE, id: 'secrets.list', action: 'secrets.manage', minRole: 'admin', method: 'GET', path: '/api/v1/secrets', auth: USER, response: list(Secret, 1000), summary: 'Secrets (names and types, never values)' });

/** Create a secret; the value is write-only */
export const secretsCreate = defineEndpoint({ ...NONE, id: 'secrets.create', action: 'secrets.manage', minRole: 'admin', method: 'POST', path: '/api/v1/secrets', auth: USER, body: CreateSecretRequest, response: Secret, summary: 'Create a secret; the value is write-only' });

/** Change a secret or replace its values */
export const secretsUpdate = defineEndpoint({ ...NONE, id: 'secrets.update', action: 'secrets.manage', minRole: 'admin', method: 'PATCH', path: '/api/v1/secrets/{id}', auth: USER, params: IdParams, body: UpdateSecretRequest, response: Secret, summary: 'Change a secret or replace its values' });

/** Delete a secret */
export const secretsDelete = defineEndpoint({ ...NONE, id: 'secrets.delete', action: 'secrets.manage', minRole: 'admin', method: 'DELETE', path: '/api/v1/secrets/{id}', auth: USER, params: IdParams, response: NoContent, status: 204, summary: 'Delete a secret' });

export const endpoints = [secretsList, secretsCreate, secretsUpdate, secretsDelete] as const;
