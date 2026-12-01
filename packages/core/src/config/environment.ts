// Environment name and key rules, and the mandatory production environment.

import { dropZeroWidth, hasInvisibleOutsideEmoji } from './text.ts';

export const ENV_NAME_MAX_LENGTH = 40;
export const ENV_KEY_MIN_LENGTH = 2;
export const ENV_KEY_MAX_LENGTH = 16;

export type EnvNameError = 'env_name_empty' | 'env_name_too_long' | 'env_name_invalid_chars' | 'env_name_taken';
export type EnvKeyError = 'env_key_too_short' | 'env_key_too_long' | 'env_key_invalid' | 'env_key_taken' | 'env_key_production_exists';

export interface EnvironmentDraft {
  readonly name: string;
  readonly key: string;
}

export type EnvCheck<E extends string> = { readonly ok: true } | { readonly ok: false; readonly error: E };

// Production is known by its key; a company has one of them, not both.
const PRODUCTION_KEYS: readonly string[] = ['prod', 'production'];

/** Comparison form of a name: no zero-width characters (an emoji with and without them looks the same), NFC, trimmed, lower case. */
export function environmentNameKey(name: string): string {
  return dropZeroWidth(name).normalize('NFC').trim().toLowerCase();
}

function checkName(name: string, taken: ReadonlySet<string>): EnvCheck<EnvNameError> {
  // Before trimming: trim would silently drop a leading BOM or a no-break space.
  if (hasInvisibleOutsideEmoji(name)) return { ok: false, error: 'env_name_invalid_chars' };
  const n = name.normalize('NFC').trim();
  const length = [...n].length;
  if (length === 0) return { ok: false, error: 'env_name_empty' };
  if (length > ENV_NAME_MAX_LENGTH) return { ok: false, error: 'env_name_too_long' };
  if (taken.has(environmentNameKey(n))) return { ok: false, error: 'env_name_taken' };
  return { ok: true };
}

function checkKey(key: string, taken: ReadonlySet<string>): EnvCheck<EnvKeyError> {
  if (key.length < ENV_KEY_MIN_LENGTH) return { ok: false, error: 'env_key_too_short' };
  if (key.length > ENV_KEY_MAX_LENGTH) return { ok: false, error: 'env_key_too_long' };
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(key)) return { ok: false, error: 'env_key_invalid' };
  if (taken.has(key)) return { ok: false, error: 'env_key_taken' };
  if (PRODUCTION_KEYS.includes(key) && PRODUCTION_KEYS.some((k) => taken.has(k))) {
    return { ok: false, error: 'env_key_production_exists' };
  }
  return { ok: true };
}

/** The name is unique within the company (NFC, case and surrounding spaces ignored) and has no hidden characters. */
export function validateEnvironmentName(name: string, existingNames: readonly string[]): EnvCheck<EnvNameError> {
  return checkName(name, new Set(existingNames.map(environmentNameKey)));
}

/**
 * The key is a short stable id (`prod`, `dev`): lower-case Latin, digits, hyphens, starts with a letter. unique(org_id, key).
 * `prod` and `production` both mean production, so a company has only one of them.
 */
export function validateEnvironmentKey(key: string, existingKeys: readonly string[]): EnvCheck<EnvKeyError> {
  return checkKey(key, new Set(existingKeys));
}

/** Production is recognised by its key only (`prod`, `production`): renaming cannot make it removable. */
export function isProductionEnvironment(env: EnvironmentDraft): boolean {
  return PRODUCTION_KEYS.includes(env.key);
}

export type EnvironmentSetError =
  | { readonly code: 'production_required' }
  | { readonly code: 'env_name'; readonly index: number; readonly error: EnvNameError }
  | { readonly code: 'env_key'; readonly index: number; readonly error: EnvKeyError };

/** Environments chosen when a company is created: each valid and unique, production present. Linear in the number of environments. */
export function validateEnvironmentSet(envs: readonly EnvironmentDraft[]): readonly EnvironmentSetError[] {
  const errors: EnvironmentSetError[] = [];
  const names = new Set<string>();
  const keys = new Set<string>();
  envs.forEach((env, index) => {
    const nameCheck = checkName(env.name, names);
    if (!nameCheck.ok) errors.push({ code: 'env_name', index, error: nameCheck.error });
    const keyCheck = checkKey(env.key, keys);
    if (!keyCheck.ok) errors.push({ code: 'env_key', index, error: keyCheck.error });
    names.add(environmentNameKey(env.name));
    keys.add(env.key);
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
  const k = dropZeroWidth(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, ENV_KEY_MAX_LENGTH)
    .replace(/-+$/g, '');
  return k.length >= ENV_KEY_MIN_LENGTH ? k : '';
}
