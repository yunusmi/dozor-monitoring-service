// Company slug: Latin letters, digits and single hyphens. Used in addresses, so it follows DNS label rules.

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;

// Names that would clash with Dozor's own addresses and services.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'admin', 'agent', 'agents', 'api', 'app', 'assets', 'auth', 'billing', 'blog', 'cdn', 'dashboard', 'docs', 'dozor',
  'ftp', 'hb', 'heartbeat', 'help', 'internal', 'login', 'logout', 'mail', 'oauth', 'root', 'signup', 'smtp',
  'static', 'status', 'support', 'system', 'web', 'ws', 'www',
]);

const TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};

export type SlugError = 'slug_too_short' | 'slug_too_long' | 'slug_invalid_chars' | 'slug_reserved';

export type SlugCheck = { readonly ok: true } | { readonly ok: false; readonly error: SlugError };

/** Company name -> slug candidate. Returns '' when nothing usable is left (the caller picks a fallback). */
export function slugify(name: string): string {
  let out = '';
  // Transliterate first: NFKD would split Cyrillic "й" into "и" plus a mark.
  for (const ch of name.toLowerCase()) {
    const t = TRANSLIT[ch];
    out += t === undefined ? ch : t;
  }
  return out
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
}

export function validateSlug(slug: string): SlugCheck {
  // Reserved first: two-letter names such as ws and hb are reserved, not merely short.
  if (RESERVED_SLUGS.has(slug)) return { ok: false, error: 'slug_reserved' };
  if (slug.length < SLUG_MIN_LENGTH) return { ok: false, error: 'slug_too_short' };
  if (slug.length > SLUG_MAX_LENGTH) return { ok: false, error: 'slug_too_long' };
  // No leading, trailing or doubled hyphens (also rules out the punycode prefix "xn--").
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return { ok: false, error: 'slug_invalid_chars' };
  return { ok: true };
}

/**
 * Picks a free valid slug: the candidate itself, otherwise `candidate-2`, `candidate-3`, ...
 * `taken` holds existing slugs in lower case. `fallback` is used when the candidate is empty.
 */
export function suggestSlug(candidate: string, taken: ReadonlySet<string>, fallback: string): string {
  const base = candidate === '' ? fallback : candidate;
  if (validateSlug(base).ok && !taken.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`;
    const head = base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/g, '');
    const next = `${head}${suffix}`;
    if (validateSlug(next).ok && !taken.has(next)) return next;
  }
  throw new RangeError('no free slug found');
}
