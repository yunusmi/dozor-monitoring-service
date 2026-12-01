// Environment name and key rules, and the mandatory production environment.

export const ENV_NAME_MAX_LENGTH = 40;
export const ENV_KEY_MIN_LENGTH = 2;
export const ENV_KEY_MAX_LENGTH = 16;

export type EnvNameError = 'env_name_empty' | 'env_name_too_long' | 'env_name_taken';
export type EnvKeyError = 'env_key_too_short' | 'env_key_too_long' | 'env_key_invalid' | 'env_key_taken';

export interface EnvironmentDraft {
  readonly name: string;
  readonly key: string;
}

export type EnvCheck<E extends string> = { readonly ok: true } | { readonly ok: false; readonly error: E };

/** The name is unique within the company, compared without case and surrounding spaces. */
export function validateEnvironmentName(name: string, existingNames: readonly string[]): EnvCheck<EnvNameError> {
  const n = name.trim();
  const length = [...n].length;
  if (length === 0) return { ok: false, error: 'env_name_empty' };
  if (length > ENV_NAME_MAX_LENGTH) return { ok: false, error: 'env_name_too_long' };
  const lower = n.toLowerCase();
  if (existingNames.some((e) => e.trim().toLowerCase() === lower)) return { ok: false, error: 'env_name_taken' };
  return { ok: true };
}

/** The key is a short stable id (`prod`, `dev`): lower-case Latin, digits, hyphens, starts with a letter. unique(org_id, key). */
export function validateEnvironmentKey(key: string, existingKeys: readonly string[]): EnvCheck<EnvKeyError> {
  if (key.length < ENV_KEY_MIN_LENGTH) return { ok: false, error: 'env_key_too_short' };
  if (key.length > ENV_KEY_MAX_LENGTH) return { ok: false, error: 'env_key_too_long' };
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(key)) return { ok: false, error: 'env_key_invalid' };
  if (existingKeys.includes(key)) return { ok: false, error: 'env_key_taken' };
  return { ok: true };
}

/** Production is recognised by key (`prod`, `production`) or by the name "production". */
export function isProductionEnvironment(env: EnvironmentDraft): boolean {
  return env.key === 'prod' || env.key === 'production' || env.name.trim().toLowerCase() === 'production';
}

export type EnvironmentSetError =
  | { readonly code: 'production_required' }
  | { readonly code: 'env_name'; readonly index: number; readonly error: EnvNameError }
  | { readonly code: 'env_key'; readonly index: number; readonly error: EnvKeyError };

/** Environments chosen when a company is created: each valid and unique, production present. */
export function validateEnvironmentSet(envs: readonly EnvironmentDraft[]): readonly EnvironmentSetError[] {
  const errors: EnvironmentSetError[] = [];
  const names: string[] = [];
  const keys: string[] = [];
  envs.forEach((env, index) => {
    const nameCheck = validateEnvironmentName(env.name, names);
    if (!nameCheck.ok) errors.push({ code: 'env_name', index, error: nameCheck.error });
    const keyCheck = validateEnvironmentKey(env.key, keys);
    if (!keyCheck.ok) errors.push({ code: 'env_key', index, error: keyCheck.error });
    names.push(env.name);
    keys.push(env.key);
  });
  if (!envs.some(isProductionEnvironment)) errors.push({ code: 'production_required' });
  return errors;
}

/** The production environment cannot be removed. */
export function canRemoveEnvironment(env: EnvironmentDraft): boolean {
  return !isProductionEnvironment(env);
}

/** Key suggestion from a name ("Development" -> "development"); empty when nothing usable is left. */
export function suggestEnvironmentKey(name: string): string {
  const k = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, ENV_KEY_MAX_LENGTH)
    .replace(/-+$/g, '');
  return k.length >= ENV_KEY_MIN_LENGTH ? k : '';
}
