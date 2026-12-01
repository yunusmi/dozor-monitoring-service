import { z } from 'zod';
import { NONE, NoContent, SecretName, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

export const SECRET_TYPES = ['password', 'login', 'token', 'ca_cert'] as const;
export const SecretType = z.enum(SECRET_TYPES);
export const MAX_SECRET_VALUE_LENGTH = 65_536;
export const MAX_SECRET_ENVS = 100;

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
  updated_at: Timestamp,
});

/** Write-only: the value of a secret for an environment (`null` = default). */
export const SecretValueInput = z.strictObject({ env_id: Uuid.nullable(), value: text(MAX_SECRET_VALUE_LENGTH, 1) });
export const CreateSecretRequest = z.strictObject({
  name: SecretName,
  type: SecretType,
  values: z.array(SecretValueInput).min(1).max(MAX_SECRET_ENVS),
});
export const UpdateSecretRequest = z.strictObject({
  name: SecretName.optional(),
  type: SecretType.optional(),
  values: z.array(SecretValueInput).min(1).max(MAX_SECRET_ENVS).optional(),
});

const IdParams = z.strictObject({ id: Uuid });

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'secrets.list', method: 'GET', path: '/api/v1/secrets', auth: USER, response: list(Secret, 1000), summary: 'Secrets (names and types, never values)' }),
  defineEndpoint({ ...NONE, id: 'secrets.create', method: 'POST', path: '/api/v1/secrets', auth: USER, body: CreateSecretRequest, response: Secret, summary: 'Create a secret; the value is write-only' }),
  defineEndpoint({ ...NONE, id: 'secrets.update', method: 'PATCH', path: '/api/v1/secrets/{id}', auth: USER, params: IdParams, body: UpdateSecretRequest, response: Secret, summary: 'Change a secret or replace its values' }),
  defineEndpoint({ ...NONE, id: 'secrets.delete', method: 'DELETE', path: '/api/v1/secrets/{id}', auth: USER, params: IdParams, response: NoContent, status: 204, summary: 'Delete a secret' }),
] as const;
