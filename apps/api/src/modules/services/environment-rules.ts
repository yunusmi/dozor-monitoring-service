// Names and keys of environments by the rules of core, as errors of the API, and the conditions of deleting an environment (Q-65).
import { type EnvKeyError, type EnvNameError, isProductionEnvironment, validateEnvironmentKey, validateEnvironmentName } from '@dozor/core/config';
import { ApiError } from '../../app/index.ts';

const TAKEN: readonly string[] = ['env_name_taken', 'env_key_taken', 'env_key_production_exists'];

export function nameError(code: EnvNameError, field = 'body.name'): ApiError {
  return new ApiError(TAKEN.includes(code) ? 'conflict' : 'validation_failed', `environment name: ${code}`, { field });
}

export function keyError(code: EnvKeyError, field = 'body.key'): ApiError {
  return new ApiError(TAKEN.includes(code) ? 'conflict' : 'validation_failed', `environment key: ${code}`, { field });
}

/** A new environment against the existing ones of the company. */
export function checkNewEnvironment(name: string, key: string, existing: readonly { name: string; key: string }[]): void {
  const n = validateEnvironmentName(name, existing.map((env) => env.name));
  if (!n.ok) throw nameError(n.error);
  const k = validateEnvironmentKey(key, existing.map((env) => env.key));
  if (!k.ok) throw keyError(k.error);
}

/** A new name of an environment against the OTHER environments of the company. */
export function checkRename(name: string, others: readonly { name: string }[]): void {
  const n = validateEnvironmentName(name, others.map((env) => env.name));
  if (!n.ok) throw nameError(n.error);
}

/** What still names an environment, read in the transaction of the deletion (Q-65 (3)). */
export interface EnvironmentHolders {
  /** env_ids of every agent of the company. */
  readonly agents: readonly (readonly string[])[];
  /** env_scope of every member, invite and API token limited to a list. */
  readonly scopes: readonly (readonly string[])[];
}

export type DeletionRefusal = 'production' | 'agent_only_here' | 'scope_only_here';

/**
 * Q-65: production is never deleted; while an agent is bound only to this environment, or a member, invite or API token has a scope
 * that names only it, the deletion is refused (reassign first). Lists that also name other existing environments lose the id.
 * `existing` are the environments of the company that still exist (archived ones excluded).
 */
export function deletionRefusal(env: { key: string; name: string }, envId: string, existing: readonly string[], holders: EnvironmentHolders): DeletionRefusal | null {
  if (isProductionEnvironment(env)) return 'production';
  const alive = new Set(existing.filter((id) => id !== envId));
  const onlyHere = (ids: readonly string[]): boolean => ids.includes(envId) && !ids.some((id) => alive.has(id));
  if (holders.agents.some(onlyHere)) return 'agent_only_here';
  if (holders.scopes.some(onlyHere)) return 'scope_only_here';
  return null;
}
