import { toClient } from '@dozor/contracts/common';
import { Secret } from '@dozor/contracts/secrets';
import type { useApi } from '../../app/public';

/**
 * API of S6 = `packages/contracts/src/secrets` (GET/POST /secrets, PATCH/DELETE /secrets/{id}); paths are relative to the api base.
 * ASSUMPTIONS, one place to change:
 *  - `used_by` is a list of check ids only (no names), so the screen shows a COUNT and the delete warning, not "gateway · 1 эндпоинт".
 *  - `value_env_ids` has `null` for the default value (all environments) and ids of environments with their own value.
 *  - Rotation = PATCH {values: [{env_id, value}]}: it replaces the value of that environment (or the default) and returns the Secret.
 *  - Deleting a secret that checks use is allowed by the contract: the screen only WARNS (the server decides).
 *  - minRole 'admin' of the endpoints is provisional (Q-54); the screen asks for admin and an unrestricted env_scope (fails closed).
 *  - The server never returns a value, and this client never keeps one: a value lives in the state of a dialog until submit.
 */
export interface SecretRow {
  readonly id: string;
  readonly name: string;
  /** One of SECRET_TYPES, or a string of a newer server (shown as "other"). */
  readonly type: string;
  readonly usedBy: readonly string[];
  /** `null` = the default value for all environments. */
  readonly valueEnvIds: readonly (string | null)[];
  readonly updatedAt: string;
}

export interface SecretValueWrite {
  /** `null` = the default value. */
  readonly envId: string | null;
  readonly value: string;
}

export interface CreateSecretInput {
  readonly name: string;
  readonly type: string;
  readonly values: readonly SecretValueWrite[];
}

export interface SecretsSource {
  list(signal: AbortSignal): Promise<readonly SecretRow[]>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  create(input: CreateSecretInput, idempotencyKey: string): Promise<SecretRow>;
  /** Replaces the value of each given environment; the old value is never read. */
  replaceValues(id: string, values: readonly SecretValueWrite[]): Promise<SecretRow>;
  remove(id: string): Promise<void>;
}

const CLIENT_SECRET = toClient(Secret);

/** Tolerant reading of one row; only the known fields are copied, so nothing else the server might send is ever kept. */
export function parseSecret(raw: unknown): SecretRow | null {
  const parsed = CLIENT_SECRET.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  return { id: s.id, name: s.name, type: s.type, usedBy: [...s.used_by], valueEnvIds: [...s.value_env_ids], updatedAt: s.updated_at };
}

export function parseSecretList(raw: unknown): SecretRow[] {
  if (!Array.isArray(raw)) throw new TypeError('secrets: the answer is not a list');
  const rows: SecretRow[] = [];
  for (const item of raw as unknown[]) {
    const row = parseSecret(item);
    if (row !== null) rows.push(row);
  }
  return rows;
}

function parseOne(raw: unknown): SecretRow {
  const row = parseSecret(raw);
  if (row === null) throw new TypeError('secrets: unreadable secret');
  return row;
}

const toBody = (values: readonly SecretValueWrite[]) => values.map((v) => ({ env_id: v.envId, value: v.value }));

export function createHttpSecretsSource(api: ReturnType<typeof useApi>): SecretsSource {
  return {
    list: (signal) => api.request({ path: '/secrets', signal, parse: parseSecretList }),
    create: (input, idempotencyKey) =>
      api.request({ method: 'POST', path: '/secrets', idempotencyKey, body: { name: input.name, type: input.type, values: toBody(input.values) }, parse: parseOne }),
    replaceValues: (id, values) => api.request({ method: 'PATCH', path: `/secrets/${encodeURIComponent(id)}`, body: { values: toBody(values) }, parse: parseOne }),
    remove: (id) => api.request({ method: 'DELETE', path: `/secrets/${encodeURIComponent(id)}`, parse: () => undefined }),
  };
}
