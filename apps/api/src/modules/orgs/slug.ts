// The address (slug) of a new company. Slugs are unique over all companies, and a tenant scope sees only its own company, so the free
// one is found by trying: each insert runs in a savepoint, a unique violation of orgs_slug_key marks that slug taken and the next
// candidate of core (`acme`, `acme-2`, `acme-3`, ...) is tried. After SLUG_ATTEMPTS a random suffix ends the search quickly.
import { randomBytes } from 'node:crypto';
import { SLUG_MAX_LENGTH, slugify, suggestSlug, validateSlug } from '@dozor/core/config';
import { DbError, type Scope } from '@dozor/database/client';
import { ApiError, type ApiModels } from '../../app/index.ts';

export const SLUG_ATTEMPTS = 20;
export const RANDOM_ATTEMPTS = 3;
/** Used when the name gives nothing usable (only signs, or a reserved word). */
export const FALLBACK_SLUG = 'company';
const RANDOM_LENGTH = 6;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function randomSuffix(bytes: (size: number) => Buffer = randomBytes): string {
  // 36 does not divide 256: the small bias does not matter for a suffix that is only meant to be free, not secret.
  return [...bytes(RANDOM_LENGTH)].map((byte) => ALPHABET[byte % ALPHABET.length]).join('');
}

/** `<name>-<random>`, always a valid slug. */
export function randomSlug(name: string, suffix: string): string {
  const base = slugify(name);
  const head = (validateSlug(base).ok ? base : FALLBACK_SLUG).slice(0, SLUG_MAX_LENGTH - suffix.length - 1).replace(/-+$/g, '');
  return `${head === '' ? FALLBACK_SLUG : head}-${suffix}`;
}

const isSlugTaken = (error: unknown): boolean => error instanceof DbError && error.code === 'unique_violation' && error.constraint === 'orgs_slug_key';

/**
 * Runs `insert(slug)` in a savepoint with free candidates until one is accepted. Other errors go through. When nothing is free:
 * 409 `slug_taken` (in practice unreachable: the random suffix has 36^6 values).
 */
export async function withFreeSlug<T>(
  scope: Pick<Scope<ApiModels>, 'savepoint'>,
  name: string,
  insert: (slug: string) => Promise<T>,
  suffix: () => string = randomSuffix,
): Promise<T> {
  const taken = new Set<string>();
  const candidate = slugify(name);
  const attempt = async (slug: string): Promise<{ ok: true; value: T } | { ok: false }> => {
    try {
      return { ok: true, value: await scope.savepoint(() => insert(slug)) };
    } catch (error) {
      if (!isSlugTaken(error)) throw error;
      taken.add(slug);
      return { ok: false };
    }
  };
  for (let i = 0; i < SLUG_ATTEMPTS; i += 1) {
    const result = await attempt(suggestSlug(candidate, taken, FALLBACK_SLUG));
    if (result.ok) return result.value;
  }
  for (let i = 0; i < RANDOM_ATTEMPTS; i += 1) {
    const result = await attempt(randomSlug(name, suffix()));
    if (result.ok) return result.value;
  }
  throw new ApiError('slug_taken', 'no free address for this name, try another name', { field: 'body.name' });
}
